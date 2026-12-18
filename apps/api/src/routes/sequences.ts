import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { notifyTenantOwnersAndAdmins } from "../lib/notify.js";
import { advanceDueEnrollments } from "../lib/advanceSequences.js";
import { evaluateQualification, computeCadenceMultiplier, type LeadScoreRow } from "../lib/leadPromotion.js";
import { checkSendEligibility } from "../lib/suppression.js";
import { prepareDraftForEnrollment } from "../lib/sequenceDrafts.js";
import { gatherCampaignIntelligence } from "../lib/campaignIntelligence.js";
import { generateSequenceProposal, SEQUENCE_TONES } from "../lib/sequenceGenerator.js";
import { checkLeadQualificationGate } from "../lib/leadQualification.js";
import { gatherSequenceAutoConfigContext, determineSequenceSettingsFromGrowthJourney } from "../lib/sequenceAutoConfig.js";

/**
 * sequencesRouter: mounted at
 * /api/v1/tenants/:tenantId/projects/:projectId/sequences
 *
 * Roadmap item 10 ("Multi-step sequences"): an editable sequence is a
 * `sequences` row plus its ordered `sequence_steps` (e.g. Day 0 email,
 * Day 3 call task, Day 7 follow-up email, Day 14 final note). Enrolling a
 * lead and stopping a sequence are handled by sequenceEnrollmentsRouter
 * below; actually *advancing* enrollments over time is
 * apps/api/src/lib/advanceSequences.ts, exposed via POST .../advance.
 *
 * PATCH here replaces the full `steps` array when one is supplied — for an
 * MVP "editable sequence" this is simpler and safer than diffing
 * individual step edits (no partial-step-update endpoint exists; send the
 * complete desired step list). This is a deliberate scope choice, not an
 * oversight.
 *
 * NOTE: this router is intentionally not wired into app.ts here (file
 * boundaries for this task excluded app.ts) — whoever integrates roadmap
 * items 10/11 end-to-end should mount it the same way campaignsRouter is
 * mounted, at the path above, guarded by requireAuth + requireTenantMembership
 * (already applied inside this file).
 *
 * sequenceEnrollmentsRouter is mounted as a NESTED sub-router of
 * sequencesRouter at "/:sequenceId/enrollments" (not as a separate sibling
 * app.use() at an overlapping prefix) — mounting two routers at overlapping
 * path prefixes (e.g. ".../sequences" and ".../sequences/:sequenceId/
 * enrollments" as siblings) makes Express run requireAuth/
 * requireTenantMembership TWICE for every enrollments request (once per
 * router's own .use()), double-opening a tenant-scoped transaction for one
 * request. Nesting avoids that: only sequencesRouter's auth/tenant
 * middleware runs, and sequenceEnrollmentsRouter inherits req.tenantId /
 * req.tenantDb from it. The externally-visible mount path is unchanged:
 * /api/v1/tenants/:tenantId/projects/:projectId/sequences/:sequenceId/enrollments
 */
export const sequencesRouter = Router({ mergeParams: true });
sequencesRouter.use(requireAuth, requireTenantMembership);

export const sequenceEnrollmentsRouter = Router({ mergeParams: true });
sequencesRouter.use("/:sequenceId/enrollments", sequenceEnrollmentsRouter);

const STEP_TYPES = ["email", "call_task", "linkedin_task", "follow_up_email", "final_note", "whatsapp"] as const;
const DRAFT_VARIANT_CHANNELS = ["email", "whatsapp", "call_script", "linkedin_note"] as const;
const STOP_REASONS = ["replied", "unsubscribed", "bounced", "meeting_booked", "manual"] as const;

const stepSchema = z.object({
  stepOrder: z.number().int().min(0),
  dayOffset: z.number().int().min(0),
  stepType: z.enum(STEP_TYPES),
  messageDraftVariantChannel: z.enum(DRAFT_VARIANT_CHANNELS).nullish(),
  taskInstructions: z.string().trim().max(5000).nullish(),
});

const createSequenceSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  objective: z.string().trim().max(2000).optional(),
  campaignId: z.string().uuid().optional(),
  targetIcpProfileId: z.string().uuid().optional(),
  isActive: z.boolean().optional(),
  steps: z.array(stepSchema).max(100).optional(),
});

const updateSequenceSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  objective: z.string().trim().max(2000).nullable().optional(),
  campaignId: z.string().uuid().nullable().optional(),
  targetIcpProfileId: z.string().uuid().nullable().optional(),
  isActive: z.boolean().optional(),
  steps: z.array(stepSchema).max(100).optional(),
});

const enrollSchema = z.object({
  leadId: z.string().uuid(),
});

const stopSchema = z.object({
  reason: z.enum(STOP_REASONS),
});

const SEQUENCE_STATUSES = ["draft", "pending_approval", "active", "paused", "completed", "archived"] as const;

const generateSequenceSchema = z.object({
  objective: z.string().trim().min(1).max(2000),
  targetIcpProfileId: z.string().uuid().optional(),
  preferredChannels: z.array(z.string().trim().max(50)).max(10).default([]),
  stepCount: z.coerce.number().int().min(1).max(20).default(4),
  durationDays: z.coerce.number().int().min(1).max(365).default(14),
  tone: z.enum(SEQUENCE_TONES).optional(),
  mainOfferOrCta: z.string().trim().max(500).optional(),
});

const eligibleLeadsQuerySchema = z.object({
  icpProfileId: z.string().uuid().optional(),
  minScore: z.coerce.number().min(0).max(100).optional(),
  status: z.string().trim().max(50).optional(),
  campaignId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

const SEQUENCE_COLUMNS = `id, tenant_id, project_id, name, description, objective, status, is_active, generation_source, generation_meta, campaign_id, target_icp_profile_id, created_at, updated_at`;
const STEP_COLUMNS = `id, tenant_id, sequence_id, step_order, day_offset, step_type, message_draft_variant_channel, task_instructions, created_at`;
const ENROLLMENT_COLUMNS = `id, tenant_id, sequence_id, lead_id, status, current_step_order, cadence_multiplier, enrolled_at, stopped_at, created_at, updated_at`;

const STOP_REASON_TO_STATUS: Record<(typeof STOP_REASONS)[number], string> = {
  replied: "stopped_replied",
  unsubscribed: "stopped_unsubscribed",
  bounced: "stopped_bounced",
  meeting_booked: "stopped_meeting_booked",
  manual: "stopped_manual",
};

async function loadProjectOr404(tenantDb: import("pg").PoolClient, tenantId: string, projectId: string) {
  const project = await tenantDb.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    tenantId,
  ]);
  if (project.rowCount === 0) throw Errors.notFound("Project not found");
}

async function loadSequenceOr404(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  projectId: string,
  sequenceId: string,
) {
  const result = await tenantDb.query(
    `SELECT ${SEQUENCE_COLUMNS} FROM sequences WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [sequenceId, tenantId, projectId],
  );
  if (result.rowCount === 0) throw Errors.notFound("Sequence not found");
  return result.rows[0];
}

async function replaceSteps(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  sequenceId: string,
  steps: z.infer<typeof stepSchema>[],
) {
  await tenantDb.query("DELETE FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2", [
    sequenceId,
    tenantId,
  ]);
  const inserted: unknown[] = [];
  for (const step of steps) {
    const result = await tenantDb.query(
      `INSERT INTO sequence_steps (tenant_id, sequence_id, step_order, day_offset, step_type, message_draft_variant_channel, task_instructions)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${STEP_COLUMNS}`,
      [
        tenantId,
        sequenceId,
        step.stepOrder,
        step.dayOffset,
        step.stepType,
        step.messageDraftVariantChannel ?? null,
        step.taskInstructions ?? null,
      ],
    );
    inserted.push(result.rows[0]);
  }
  return inserted;
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/sequences */
sequencesRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const result = await req.tenantDb!.query(
      `SELECT ${SEQUENCE_COLUMNS} FROM sequences
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY created_at DESC
       LIMIT 200`,
      [req.tenantId, projectId],
    );
    res.json({ sequences: result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/sequences — creates the sequence and its steps transactionally */
sequencesRouter.post("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const body = createSequenceSchema.parse(req.body);

    // Every new sequence starts as a real draft — is_active is NOT settable
    // from this create payload (the pre-existing `isActive` field is now
    // accepted but ignored on create; see updateSequenceSchema/PATCH for
    // the ordinary pause/resume toggle on an already-approved sequence).
    // Activation only ever happens through submit-for-approval ->
    // approvals.ts's decision route, or the explicit /pause,/resume
    // lifecycle actions below on a sequence that has already been
    // approved once — never silently on create.
    const result = await req.tenantDb!.query(
      `INSERT INTO sequences (tenant_id, project_id, name, description, objective, campaign_id, target_icp_profile_id, is_active, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'draft')
       RETURNING ${SEQUENCE_COLUMNS}`,
      [
        req.tenantId,
        projectId,
        body.name,
        body.description ?? null,
        body.objective ?? null,
        body.campaignId ?? null,
        body.targetIcpProfileId ?? null,
      ],
    );
    const sequence = result.rows[0];

    const steps = body.steps && body.steps.length > 0 ? await replaceSteps(req.tenantDb!, req.tenantId!, sequence.id, body.steps) : [];

    res.status(201).json({ sequence, steps });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/generate
 *
 * "Generate with AI" (Outreach Automation Workspace). Gathers real business
 * intelligence (lib/campaignIntelligence.ts — reused as-is, not a second
 * gatherer) and asks the one existing LLM provider abstraction
 * (lib/sequenceGenerator.ts) for a sequence STRUCTURE: name/description/
 * objective + an ordered step list (day offset, step type, channel, a short
 * purpose label, and task guidance for non-email steps). It never generates
 * actual message subject/body copy — that remains the job of the existing,
 * evidence-grounded per-lead drafting pipeline (lib/draftMessage.ts /
 * lib/sequenceDrafts.ts), triggered per-enrollment once leads are added.
 * Creates the sequence as a real 'draft' row (generation_source='ai'),
 * exactly like a manually-built one — same downstream approval/activation
 * path, no special-cased "AI sequence" lifecycle.
 */
sequencesRouter.post("/generate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const body = generateSequenceSchema.parse(req.body);

    let targetIcpName: string | null = null;
    if (body.targetIcpProfileId) {
      const icp = await req.tenantDb!.query("SELECT name FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3", [
        body.targetIcpProfileId,
        req.tenantId,
        projectId,
      ]);
      if (icp.rowCount === 0) throw Errors.badRequest("targetIcpProfileId does not belong to this project");
      targetIcpName = icp.rows[0].name;
    }

    const intelligence = await gatherCampaignIntelligence(req.tenantDb!, req.tenantId!, projectId);
    const generation = await generateSequenceProposal(req.tenantDb!, req.tenantId!, projectId, intelligence, body, targetIcpName);

    if (generation.status !== "ok" || !generation.proposal) {
      return res.json({
        status: generation.status,
        message: generation.message,
        sequence: null,
        steps: null,
      });
    }

    const proposal = generation.proposal;
    const sequenceResult = await req.tenantDb!.query(
      `INSERT INTO sequences (tenant_id, project_id, name, description, objective, campaign_id, target_icp_profile_id, is_active, status, generation_source, generation_meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'draft', 'ai', $8::jsonb)
       RETURNING ${SEQUENCE_COLUMNS}`,
      [
        req.tenantId,
        projectId,
        proposal.name,
        proposal.description,
        proposal.objective,
        null,
        body.targetIcpProfileId ?? null,
        JSON.stringify({
          whyRecommended: proposal.whyRecommended,
          confidence: proposal.confidence,
          input: body,
          providerName: generation.providerName,
          modelUsed: generation.modelUsed,
          generatedAt: new Date().toISOString(),
        }),
      ],
    );
    const sequence = sequenceResult.rows[0];

    const steps = await replaceSteps(
      req.tenantDb!,
      req.tenantId!,
      sequence.id,
      proposal.steps.map((s, i) => ({
        stepOrder: i,
        dayOffset: s.dayOffset,
        stepType: s.stepType,
        messageDraftVariantChannel: s.messageDraftVariantChannel,
        taskInstructions: s.taskInstructions,
      })),
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'sequence.generated', 'sequence', $3, $4::jsonb)`,
      [req.tenantId, req.userId, sequence.id, JSON.stringify({ providerName: generation.providerName, modelUsed: generation.modelUsed })],
    );

    res.status(201).json({
      status: "ok",
      message: null,
      sequence,
      steps,
      whyRecommended: proposal.whyRecommended,
      confidence: proposal.confidence,
    });
  } catch (err) {
    next(err);
  }
});

const generateFromGrowthJourneySchema = z
  .object({
    // Optional overrides — the whole point of this route is that none of
    // these are required. Supplying one lets a caller nudge a single
    // auto-determined setting (e.g. the dashboard's "advanced edit" panel
    // after generation) without going back to the fully-manual form.
    objective: z.string().trim().min(1).max(2000).optional(),
    targetIcpProfileId: z.string().uuid().optional(),
    preferredChannels: z.array(z.string().trim().max(50)).max(10).optional(),
    stepCount: z.coerce.number().int().min(1).max(20).optional(),
    durationDays: z.coerce.number().int().min(1).max(365).optional(),
    tone: z.enum(SEQUENCE_TONES).optional(),
    mainOfferOrCta: z.string().trim().max(500).optional(),
  })
  .default({});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/generate-from-growth-journey
 *
 * "Generate from my Growth Journey" — the redesigned primary AI sequence
 * creation experience. Unlike POST /generate above (which requires the
 * caller to supply all 7 settings), this route determines every setting
 * itself from real, already-persisted business/marketing/prospect data
 * (sequenceAutoConfig.ts's gatherSequenceAutoConfigContext +
 * determineSequenceSettingsFromGrowthJourney — a deterministic mapping, no
 * LLM call, no fabrication), then calls the EXACT SAME
 * generateSequenceProposal() /generate already uses for the actual
 * structure-generation LLM call. No duplicate generation logic exists.
 *
 * Any field present in the request body overrides the auto-determined
 * value for that one field only — everything else is still auto-determined
 * (supports an "advanced edit before generating" affordance without
 * forcing the user through the full manual form).
 *
 * Creates a real 'draft' sequence exactly like /generate (same approval/
 * activation path, same generation_source='ai') — the only difference is
 * generation_meta.source = 'growth_journey', plus the response surfaces
 * `contextSources`/`warnings` so the UI can show which Growth Journey
 * stages actually contributed data and any honest missing-context notes.
 * Never enrolls a lead and never sends anything — identical
 * draft-only/approval-gated behavior as every other sequence creation path.
 */
sequencesRouter.post("/generate-from-growth-journey", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const overrides = generateFromGrowthJourneySchema.parse(req.body);

    const intelligence = await gatherCampaignIntelligence(req.tenantDb!, req.tenantId!, projectId);
    const autoContext = await gatherSequenceAutoConfigContext(req.tenantDb!, req.tenantId!, projectId);
    const determined = determineSequenceSettingsFromGrowthJourney(intelligence, autoContext);

    let targetIcpName = determined.targetIcpName;
    if (overrides.targetIcpProfileId) {
      const icp = await req.tenantDb!.query("SELECT name FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3", [
        overrides.targetIcpProfileId,
        req.tenantId,
        projectId,
      ]);
      if (icp.rowCount === 0) throw Errors.badRequest("targetIcpProfileId does not belong to this project");
      targetIcpName = icp.rows[0].name;
    }

    const generationInput = {
      objective: overrides.objective ?? determined.input.objective,
      targetIcpProfileId: overrides.targetIcpProfileId ?? determined.input.targetIcpProfileId,
      preferredChannels: overrides.preferredChannels ?? determined.input.preferredChannels,
      stepCount: overrides.stepCount ?? determined.input.stepCount,
      durationDays: overrides.durationDays ?? determined.input.durationDays,
      tone: overrides.tone ?? determined.input.tone,
      mainOfferOrCta: overrides.mainOfferOrCta ?? determined.input.mainOfferOrCta,
    };

    const generation = await generateSequenceProposal(req.tenantDb!, req.tenantId!, projectId, intelligence, generationInput, targetIcpName);

    if (generation.status !== "ok" || !generation.proposal) {
      return res.json({
        status: generation.status,
        message: generation.message,
        sequence: null,
        steps: null,
        contextSources: determined.contextSources,
        warnings: determined.warnings,
      });
    }

    const proposal = generation.proposal;
    const sequenceResult = await req.tenantDb!.query(
      `INSERT INTO sequences (tenant_id, project_id, name, description, objective, campaign_id, target_icp_profile_id, is_active, status, generation_source, generation_meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'draft', 'ai', $8::jsonb)
       RETURNING ${SEQUENCE_COLUMNS}`,
      [
        req.tenantId,
        projectId,
        proposal.name,
        proposal.description,
        proposal.objective,
        null,
        generationInput.targetIcpProfileId ?? null,
        JSON.stringify({
          source: "growth_journey",
          whyRecommended: proposal.whyRecommended,
          confidence: proposal.confidence,
          input: generationInput,
          contextSources: determined.contextSources,
          warnings: determined.warnings,
          providerName: generation.providerName,
          modelUsed: generation.modelUsed,
          generatedAt: new Date().toISOString(),
        }),
      ],
    );
    const sequence = sequenceResult.rows[0];

    const steps = await replaceSteps(
      req.tenantDb!,
      req.tenantId!,
      sequence.id,
      proposal.steps.map((s, i) => ({
        stepOrder: i,
        dayOffset: s.dayOffset,
        stepType: s.stepType,
        messageDraftVariantChannel: s.messageDraftVariantChannel,
        taskInstructions: s.taskInstructions,
      })),
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'sequence.generated_from_growth_journey', 'sequence', $3, $4::jsonb)`,
      [req.tenantId, req.userId, sequence.id, JSON.stringify({ providerName: generation.providerName, modelUsed: generation.modelUsed, contextSources: determined.contextSources })],
    );

    res.status(201).json({
      status: "ok",
      message: null,
      sequence,
      steps,
      whyRecommended: proposal.whyRecommended,
      confidence: proposal.confidence,
      contextSources: determined.contextSources,
      warnings: determined.warnings,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/overview
 *
 * Real, database-backed Overview metrics for the workspace's top section —
 * registered BEFORE GET /:id so Express never matches "overview" as an :id
 * value (same route-ordering rule as campaigns.ts's intelligence-readiness
 * route). Every number is a real COUNT/SUM — zero, not a fabricated
 * placeholder, when nothing exists yet.
 */
sequencesRouter.get("/overview", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const sequenceCounts = await req.tenantDb!.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'active')::int AS active
       FROM sequences WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
    );
    const enrolled = await req.tenantDb!.query(
      `SELECT count(*)::int AS total
       FROM sequence_enrollments se JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE se.tenant_id = $1 AND s.project_id = $2`,
      [req.tenantId, projectId],
    );
    // "Messages sent": a real, persisted count from communication_events
    // (742_create_communication_events.sql) — a `provider_accepted` row is
    // only ever written when a real, configured EmailProvider/WhatsAppProvider
    // genuinely accepted the message (see lib/advanceSequences.ts). This
    // replaces the old ephemeral-per-tick emailsSent/whatsappSent counters
    // this route previously had no persisted way to report.
    const messagesSentResult = await req.tenantDb!.query(
      `SELECT count(*)::int AS total
       FROM communication_events ce
       JOIN sequence_enrollments se ON se.id = ce.sequence_enrollment_id AND se.tenant_id = ce.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE ce.tenant_id = $1 AND s.project_id = $2 AND ce.event_type = 'provider_accepted'`,
      [req.tenantId, projectId],
    );
    // "bounced": a real, persisted count via suppression_list, which IS
    // written by a real bounce webhook. suppression_list has no lead_id
    // column (email/phone only — see 041_create_suppression_list.sql) —
    // joined via the enrolled lead's own email instead.
    const bounced = await req.tenantDb!.query(
      `SELECT count(*)::int AS total FROM suppression_list sl
       WHERE sl.tenant_id = $1 AND sl.reason = 'bounced'
         AND sl.email IN (
           SELECT l.email FROM leads l
           JOIN sequence_enrollments se ON se.lead_id = l.id AND se.tenant_id = l.tenant_id
           JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
           WHERE se.tenant_id = $1 AND s.project_id = $2 AND l.email IS NOT NULL
         )`,
      [req.tenantId, projectId],
    );
    const replies = await req.tenantDb!.query(
      `SELECT count(*)::int AS total
       FROM lead_replies lr
       WHERE lr.tenant_id = $1
         AND lr.lead_id IN (
           SELECT se.lead_id FROM sequence_enrollments se JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
           WHERE se.tenant_id = $1 AND s.project_id = $2
         )`,
      [req.tenantId, projectId],
    );
    const conversions = await req.tenantDb!.query(
      `SELECT count(*)::int AS total FROM sequence_enrollments se
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE se.tenant_id = $1 AND s.project_id = $2 AND se.status = 'stopped_meeting_booked'`,
      [req.tenantId, projectId],
    );
    const tasksCreatedResult = await req.tenantDb!.query(
      `SELECT count(*)::int AS total FROM crm_tasks
       WHERE tenant_id = $1 AND project_id = $2 AND sequence_enrollment_id IS NOT NULL`,
      [req.tenantId, projectId],
    );

    res.json({
      totalSequences: sequenceCounts.rows[0].total,
      activeSequences: sequenceCounts.rows[0].active,
      leadsEnrolled: enrolled.rows[0].total,
      // Real, persisted communication_events count (see query above) — a
      // call_task/linkedin_task step creates a crm_tasks row instead, so
      // that is reported separately, never conflated with an actual send.
      messagesSent: messagesSentResult.rows[0].total,
      sequenceTasksCreated: tasksCreatedResult.rows[0].total,
      repliesReceived: replies.rows[0].total,
      bounced: bounced.rows[0].total,
      meetingsBooked: conversions.rows[0].total,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/funnel
 *
 * Outreach Overview acquisition funnel (Sprint 1.5). Every stage below is a
 * real COUNT over an existing table — never inferred from a later/earlier
 * stage, never a message-creation event reported as "sent", never a "sent"
 * event reported as "delivered". A stage whose underlying event is not
 * persisted anywhere in this schema reports `trackable: false` and
 * `count: null` ("Not tracked") rather than a fabricated zero.
 *
 * Counting basis: UNIQUE PROSPECTS (distinct lead_id), not sequence
 * enrollments — a lead enrolled in two sequences is counted once at every
 * funnel stage from "Enrolled" onward. This is stated explicitly in the
 * response (`countingBasis`) since a lead could otherwise be double-counted
 * across sequences.
 *
 * "Qualified prospects available" is a SEPARATE population (Stage 5
 * discovery's qualified_leads, keyed by discovered_organizations, not
 * leads) from every later stage (keyed by leads.id once promoted and
 * enrolled) — so no conversion % is computed from that stage into
 * "Enrolled": a lead can also be enrolled from a non-discovery source
 * (manual entry, public form), so "enrolled / qualified" would not be a
 * valid same-population percentage. Every other stage's conversion % is
 * computed against "Enrolled" (the funnel's base, since every later stage
 * is a real subset of leads ever enrolled in a sequence in this project).
 */
sequencesRouter.get("/funnel", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const since = req.query.since ? z.string().datetime().parse(req.query.since) : null;
    const sinceClause = since ? `AND se.enrolled_at >= $3` : "";
    const params = since ? [req.tenantId, projectId, since] : [req.tenantId, projectId];

    const qualifiedResult = await req.tenantDb!.query(
      `SELECT count(*)::int AS total FROM qualified_leads
       WHERE tenant_id = $1 AND project_id = $2 AND status IN ('qualified', 'promoted')`,
      [req.tenantId, projectId],
    );

    const enrolledResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT se.lead_id)::int AS total
       FROM sequence_enrollments se JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE se.tenant_id = $1 AND s.project_id = $2 ${sinceClause}`,
      params,
    );

    // Real, persisted outbound-contact-action signal: crm_tasks created
    // from a call_task/linkedin_task sequence step — reported as a labeled
    // partial signal alongside "Contacted" below (a call/LinkedIn task is a
    // human-driven manual action, not itself a confirmed send).
    const taskContactResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT ct.lead_id)::int AS total
       FROM crm_tasks ct JOIN sequence_enrollments se ON se.id = ct.sequence_enrollment_id AND se.tenant_id = ct.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE ct.tenant_id = $1 AND s.project_id = $2 ${sinceClause}`,
      params,
    );

    // "Contacted": distinct enrolled leads with a real, provider-confirmed
    // communication_events 'provider_accepted' row (742_create_
    // communication_events.sql) — a genuine send a configured
    // EmailProvider/WhatsAppProvider actually accepted, never a "generated"
    // draft or an "attempted" send that was never accepted.
    const contactedSinceClause = since ? `AND ce.occurred_at >= $3` : "";
    const contactedResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT ce.lead_id)::int AS total
       FROM communication_events ce
       JOIN sequence_enrollments se ON se.id = ce.sequence_enrollment_id AND se.tenant_id = ce.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE ce.tenant_id = $1 AND s.project_id = $2 AND ce.event_type = 'provider_accepted' ${contactedSinceClause}`,
      params,
    );

    // "Delivered": real delivery confirmation only exists for WhatsApp in
    // this schema today (Meta's Cloud API delivery-status webhook — see
    // routes/whatsappWebhooks.ts). Plain SMTP has no delivery confirmation,
    // so this count is real but partial — noted explicitly in `definition`,
    // never silently equated with "Contacted".
    const deliveredResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT ce.lead_id)::int AS total
       FROM communication_events ce
       JOIN sequence_enrollments se ON se.id = ce.sequence_enrollment_id AND se.tenant_id = ce.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE ce.tenant_id = $1 AND s.project_id = $2 AND ce.event_type = 'delivered' ${contactedSinceClause}`,
      params,
    );

    const engagedResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT lr.lead_id)::int AS total
       FROM lead_replies lr
       JOIN sequence_enrollments se ON se.lead_id = lr.lead_id AND se.tenant_id = lr.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE lr.tenant_id = $1 AND s.project_id = $2 ${sinceClause}`,
      params,
    );

    const positiveResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT lr.lead_id)::int AS total
       FROM lead_replies lr
       JOIN sequence_enrollments se ON se.lead_id = lr.lead_id AND se.tenant_id = lr.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE lr.tenant_id = $1 AND s.project_id = $2 AND lr.classification = 'interested' ${sinceClause}`,
      params,
    );

    const meetingsResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT m.lead_id)::int AS total
       FROM meetings m
       JOIN sequence_enrollments se ON se.lead_id = m.lead_id AND se.tenant_id = m.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE m.tenant_id = $1 AND m.project_id = $2 AND s.project_id = $2 AND m.status != 'cancelled' ${sinceClause}`,
      params,
    );

    const opportunitiesResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT d.lead_id)::int AS total
       FROM deals d
       JOIN sequence_enrollments se ON se.lead_id = d.lead_id AND se.tenant_id = d.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE d.tenant_id = $1 AND d.project_id = $2 ${sinceClause}`,
      params,
    );

    const customersResult = await req.tenantDb!.query(
      `SELECT count(DISTINCT c.lead_id)::int AS total
       FROM customers c
       JOIN sequence_enrollments se ON se.lead_id = c.lead_id AND se.tenant_id = c.tenant_id
       JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
       WHERE c.tenant_id = $1 AND c.project_id = $2 ${sinceClause}`,
      params,
    );

    const enrolled = enrolledResult.rows[0].total as number;
    const pct = (n: number | null): number | null => (n === null || enrolled === 0 ? null : Math.round((n / enrolled) * 1000) / 10);

    const engaged = engagedResult.rows[0].total as number;
    const positive = positiveResult.rows[0].total as number;
    const meetings = meetingsResult.rows[0].total as number;
    const opportunities = opportunitiesResult.rows[0].total as number;
    const customers = customersResult.rows[0].total as number;
    const taskContacted = taskContactResult.rows[0].total as number;
    const contacted = contactedResult.rows[0].total as number;
    const delivered = deliveredResult.rows[0].total as number;

    res.json({
      reportingPeriod: { since, until: new Date().toISOString() },
      countingBasis: "unique_prospects",
      // Gap closed (Stage 7 hardening, docs/STAGE_6_7_GAP_REPORT.md): every
      // stage from "meetings_booked" onward is a real COUNT of leads who
      // were enrolled AND later have a real meeting/deal/won-deal row — a
      // correlation (same lead_id, no outreach-outcome link column exists
      // anywhere in this schema), never a causal claim that the sequence
      // produced the meeting/deal. A lead can close for reasons entirely
      // unrelated to this sequence (an inbound inquiry, a different
      // channel); this endpoint has no way to rule that out, and does not
      // pretend to.
      attributionNote:
        "Stages from 'Meetings booked' onward show correlation, not causation: these are enrolled leads who later have a real meeting/deal/won-deal record, not leads this sequence is proven to have caused to convert.",
      stages: [
        {
          key: "qualified_prospects",
          label: "Qualified prospects available",
          count: qualifiedResult.rows[0].total,
          conversionPct: null,
          trackable: true,
          definition: "Stage 5 discovery organizations currently 'qualified' or already 'promoted' (qualified_leads table) — a separate population from the enrolled-lead stages below, since a lead can also be enrolled from a non-discovery source.",
          dataSource: "qualified_leads",
        },
        {
          key: "enrolled",
          label: "Enrolled",
          count: enrolled,
          conversionPct: null,
          trackable: true,
          definition: "Distinct leads (unique prospects, not enrollments) successfully enrolled in at least one sequence in this project.",
          dataSource: "sequence_enrollments",
        },
        {
          key: "contacted",
          label: "Contacted",
          count: contacted,
          conversionPct: pct(contacted),
          trackable: true,
          definition: "Distinct enrolled leads with at least one real, provider-confirmed send (communication_events 'provider_accepted' — a configured EmailProvider/WhatsAppProvider genuinely accepted the message). A call/LinkedIn task created from a sequence step is a separate, human-driven action, reported as a partial signal below rather than counted here.",
          dataSource: "communication_events",
          partialSignal: { label: "Enrolled leads with a call/LinkedIn task created from a sequence step", count: taskContacted },
        },
        {
          key: "delivered",
          label: "Delivered",
          count: delivered,
          conversionPct: pct(delivered),
          trackable: true,
          definition: "Real delivery confirmation via communication_events 'delivered' events. Currently only reachable for WhatsApp (Meta's Cloud API delivery-status webhook) — plain SMTP in this environment has no delivery-confirmation mechanism, so this count under-represents email-only sequences rather than overstating anything.",
          dataSource: "communication_events",
        },
        {
          key: "engaged",
          label: "Engaged",
          count: engaged,
          conversionPct: pct(engaged),
          trackable: true,
          definition: "Distinct enrolled leads with at least one real reply recorded in lead_replies (any classification).",
          dataSource: "lead_replies",
        },
        {
          key: "positive_replies",
          label: "Positive replies",
          count: positive,
          conversionPct: pct(positive),
          trackable: true,
          definition: "Distinct enrolled leads with at least one reply classified 'interested' by the real reply classifier (lib/classifyReply.ts).",
          dataSource: "lead_replies",
        },
        {
          key: "meetings_booked",
          label: "Meetings booked",
          count: meetings,
          conversionPct: pct(meetings),
          trackable: true,
          definition: "Distinct enrolled leads with a real, non-cancelled meetings record (manually logged or booking-provider sourced).",
          dataSource: "meetings",
        },
        {
          key: "opportunities_created",
          label: "Opportunities created",
          count: opportunities,
          conversionPct: pct(opportunities),
          trackable: true,
          definition: "Distinct enrolled leads with a real CRM deal (any stage).",
          dataSource: "deals",
        },
        {
          key: "customers_acquired",
          label: "Customers acquired",
          count: customers,
          conversionPct: pct(customers),
          trackable: true,
          definition: "Distinct enrolled leads with a deal that reached stage 'won' (the `customers` view).",
          dataSource: "customers (view over deals)",
        },
        {
          key: "onboarding_started",
          label: "Onboarding started",
          count: null,
          conversionPct: null,
          trackable: false,
          definition: "Not tracked: no customer-onboarding record/table exists in this schema yet (see audit note in the Overview page).",
          dataSource: null,
        },
      ],
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/needs-attention
 *
 * Outreach Overview "Needs attention" queue. Every item is a real row from
 * an existing table, with a reason and a link to the real page/record —
 * never a fabricated task. Runs inside the same requireTenantMembership
 * tenant-scoped transaction as every other route here, so tenant isolation
 * and RBAC are inherited, not reimplemented.
 */
sequencesRouter.get("/needs-attention", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const [pendingApprovals, interestedReplies, unclassifiedReplies, failedDeliveries, pausedSequences, overdueTasks, upcomingMeetings] =
      await Promise.all([
        req.tenantDb!.query(
          `SELECT a.id, a.reason, a.requested_at, s.id AS sequence_id, s.name AS sequence_name
           FROM approvals a JOIN sequences s ON s.id = a.sequence_id AND s.tenant_id = a.tenant_id
           WHERE a.tenant_id = $1 AND s.project_id = $2 AND a.status = 'pending'
           ORDER BY a.requested_at ASC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT lr.id, lr.received_at, l.id AS lead_id, l.name AS lead_name, l.company
           FROM lead_replies lr
           JOIN leads l ON l.id = lr.lead_id AND l.tenant_id = lr.tenant_id
           WHERE lr.tenant_id = $1 AND lr.project_id = $2 AND lr.classification = 'interested'
             AND NOT EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.id AND d.tenant_id = l.tenant_id)
           ORDER BY lr.received_at DESC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT lr.id, lr.received_at, l.id AS lead_id, l.name AS lead_name, l.company
           FROM lead_replies lr
           JOIN leads l ON l.id = lr.lead_id AND l.tenant_id = lr.tenant_id
           WHERE lr.tenant_id = $1 AND lr.project_id = $2 AND lr.classification = 'unclassified'
           ORDER BY lr.received_at DESC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT sl.id, sl.email, sl.created_at, l.id AS lead_id, l.name AS lead_name
           FROM suppression_list sl
           JOIN leads l ON l.email = sl.email AND l.tenant_id = sl.tenant_id
           JOIN sequence_enrollments se ON se.lead_id = l.id AND se.tenant_id = l.tenant_id
           JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
           WHERE sl.tenant_id = $1 AND s.project_id = $2 AND sl.reason = 'bounced'
           ORDER BY sl.created_at DESC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT s.id, s.name, count(se.id) FILTER (WHERE se.status = 'active')::int AS active_enrollments
           FROM sequences s LEFT JOIN sequence_enrollments se ON se.sequence_id = s.id AND se.tenant_id = s.tenant_id
           WHERE s.tenant_id = $1 AND s.project_id = $2 AND s.status = 'paused'
           GROUP BY s.id, s.name
           HAVING count(se.id) FILTER (WHERE se.status = 'active') > 0
           ORDER BY s.updated_at DESC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT ct.id, ct.title, ct.due_at, ct.task_type, l.id AS lead_id, l.name AS lead_name
           FROM crm_tasks ct
           JOIN leads l ON l.id = ct.lead_id AND l.tenant_id = ct.tenant_id
           WHERE ct.tenant_id = $1 AND ct.project_id = $2 AND ct.status = 'open' AND ct.due_at IS NOT NULL AND ct.due_at < now()
             AND ct.sequence_enrollment_id IS NOT NULL
           ORDER BY ct.due_at ASC LIMIT 20`,
          [req.tenantId, projectId],
        ),
        req.tenantDb!.query(
          `SELECT m.id, m.scheduled_at, m.type, m.deal_id, l.id AS lead_id, l.name AS lead_name
           FROM meetings m
           JOIN leads l ON l.id = m.lead_id AND l.tenant_id = m.tenant_id
           JOIN sequence_enrollments se ON se.lead_id = m.lead_id AND se.tenant_id = m.tenant_id
           JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
           WHERE m.tenant_id = $1 AND m.project_id = $2 AND s.project_id = $2 AND m.status = 'scheduled'
             AND m.scheduled_at BETWEEN now() AND now() + interval '48 hours'
           ORDER BY m.scheduled_at ASC LIMIT 20`,
          [req.tenantId, projectId],
        ),
      ]);

    const items = [
      ...pendingApprovals.rows.map((r: { id: string; reason: string; requested_at: string; sequence_id: string; sequence_name: string }) => ({
        type: "pending_approval",
        title: `Sequence "${r.sequence_name}" awaiting approval`,
        reason: r.reason,
        occurredAt: r.requested_at,
        linkUrl: `/follow-ups/${r.sequence_id}`,
        recordId: r.id,
      })),
      ...interestedReplies.rows.map((r: { id: string; received_at: string; lead_id: string; lead_name: string; company: string | null }) => ({
        type: "interested_awaiting_followup",
        title: `${r.lead_name}${r.company ? ` (${r.company})` : ""} replied positively — no opportunity created yet`,
        reason: "Positive reply with no CRM deal yet",
        occurredAt: r.received_at,
        linkUrl: `/leads/${r.lead_id}`,
        recordId: r.id,
      })),
      ...unclassifiedReplies.rows.map((r: { id: string; received_at: string; lead_id: string; lead_name: string; company: string | null }) => ({
        type: "reply_needs_review",
        title: `${r.lead_name}${r.company ? ` (${r.company})` : ""} reply could not be auto-classified`,
        reason: "A human should read this reply",
        occurredAt: r.received_at,
        linkUrl: `/leads/${r.lead_id}`,
        recordId: r.id,
      })),
      ...failedDeliveries.rows.map((r: { id: string; email: string; created_at: string; lead_id: string; lead_name: string }) => ({
        type: "failed_delivery",
        title: `${r.lead_name} bounced (${r.email})`,
        reason: "Suppressed for future sends — bounced",
        occurredAt: r.created_at,
        linkUrl: `/leads/${r.lead_id}`,
        recordId: r.id,
      })),
      ...pausedSequences.rows.map((r: { id: string; name: string; active_enrollments: number }) => ({
        type: "paused_sequence",
        title: `Sequence "${r.name}" is paused with ${r.active_enrollments} active enrollment(s)`,
        reason: "Resume or archive — enrolled leads are not advancing",
        occurredAt: null,
        linkUrl: `/follow-ups/${r.id}`,
        recordId: r.id,
      })),
      ...overdueTasks.rows.map((r: { id: string; title: string; due_at: string; task_type: string; lead_id: string; lead_name: string }) => ({
        type: "overdue_task",
        title: `Overdue ${r.task_type === "call" ? "call" : "LinkedIn"} task for ${r.lead_name}: ${r.title}`,
        reason: `Was due ${new Date(r.due_at).toLocaleDateString()}`,
        occurredAt: r.due_at,
        linkUrl: `/leads/${r.lead_id}`,
        recordId: r.id,
      })),
      ...upcomingMeetings.rows.map((r: { id: string; scheduled_at: string; type: string; deal_id: string | null; lead_id: string; lead_name: string }) => ({
        type: "meeting_prep",
        title: `${r.type === "demo" ? "Demo" : "Call"} with ${r.lead_name} needs prep`,
        reason: `Scheduled ${new Date(r.scheduled_at).toLocaleString()}`,
        occurredAt: r.scheduled_at,
        linkUrl: r.deal_id ? `/deals/${r.deal_id}` : `/leads/${r.lead_id}`,
        recordId: r.id,
      })),
    ];

    res.json({ items, totalCount: items.length });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/recent-activity
 *
 * Outreach Overview "Recent activity" feed. Project-wide union of real
 * events already recorded by existing tables (no new activity-log table) —
 * the same pattern GET /:id/activity already uses for a single sequence,
 * widened to the whole project.
 */
sequencesRouter.get("/recent-activity", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);

    const result = await req.tenantDb!.query(
      `SELECT * FROM (
         SELECT 'enrolled'::text AS type, se.enrolled_at AS occurred_at, l.id AS lead_id, l.name AS lead_name,
                s.id AS sequence_id, s.name AS sequence_name, NULL::text AS detail
         FROM sequence_enrollments se
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         JOIN leads l ON l.id = se.lead_id AND l.tenant_id = se.tenant_id
         WHERE se.tenant_id = $1 AND s.project_id = $2

         UNION ALL

         SELECT 'reply_received'::text, lr.received_at, l.id, l.name, se.sequence_id, s.name, lr.classification
         FROM lead_replies lr
         JOIN leads l ON l.id = lr.lead_id AND l.tenant_id = lr.tenant_id
         JOIN sequence_enrollments se ON se.lead_id = l.id AND se.tenant_id = l.tenant_id
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         WHERE lr.tenant_id = $1 AND s.project_id = $2

         UNION ALL

         SELECT 'meeting_booked'::text, m.created_at, l.id, l.name, se.sequence_id, s.name, m.type
         FROM meetings m
         JOIN leads l ON l.id = m.lead_id AND l.tenant_id = m.tenant_id
         JOIN sequence_enrollments se ON se.lead_id = m.lead_id AND se.tenant_id = m.tenant_id
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         WHERE m.tenant_id = $1 AND m.project_id = $2 AND s.project_id = $2

         UNION ALL

         SELECT 'deal_created'::text, d.created_at, l.id, l.name, se.sequence_id, s.name, d.stage
         FROM deals d
         JOIN leads l ON l.id = d.lead_id AND l.tenant_id = d.tenant_id
         JOIN sequence_enrollments se ON se.lead_id = d.lead_id AND se.tenant_id = d.tenant_id
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         WHERE d.tenant_id = $1 AND d.project_id = $2

         UNION ALL

         SELECT 'deal_won'::text, d.stage_changed_at, l.id, l.name, se.sequence_id, s.name, NULL
         FROM deals d
         JOIN leads l ON l.id = d.lead_id AND l.tenant_id = d.tenant_id
         JOIN sequence_enrollments se ON se.lead_id = d.lead_id AND se.tenant_id = d.tenant_id
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         WHERE d.tenant_id = $1 AND d.project_id = $2 AND d.stage = 'won'

         UNION ALL

         SELECT 'approval_decided'::text, a.reviewed_at, NULL, NULL, s.id, s.name, a.status
         FROM approvals a
         JOIN sequences s ON s.id = a.sequence_id AND s.tenant_id = a.tenant_id
         WHERE a.tenant_id = $1 AND s.project_id = $2 AND a.reviewed_at IS NOT NULL

         UNION ALL

         SELECT 'task_created'::text, ct.created_at, l.id, l.name, se.sequence_id, s.name, ct.title
         FROM crm_tasks ct
         JOIN sequence_enrollments se ON se.id = ct.sequence_enrollment_id AND se.tenant_id = ct.tenant_id
         JOIN sequences s ON s.id = se.sequence_id AND s.tenant_id = se.tenant_id
         JOIN leads l ON l.id = ct.lead_id AND l.tenant_id = ct.tenant_id
         WHERE ct.tenant_id = $1 AND s.project_id = $2
       ) events
       WHERE occurred_at IS NOT NULL
       ORDER BY occurred_at DESC
       LIMIT $3`,
      [req.tenantId, projectId, limit],
    );

    res.json({ activity: result.rows });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/:id — sequence + its steps */
sequencesRouter.get("/:id", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const sequence = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const steps = await req.tenantDb!.query(
      `SELECT ${STEP_COLUMNS} FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2 ORDER BY step_order ASC`,
      [sequenceId, req.tenantId],
    );

    res.json({ sequence, steps: steps.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/v1/tenants/:tenantId/projects/:projectId/sequences/:id
 *
 * Updates name/description/objective/campaignId/targetIcpProfileId. If
 * `steps` is present, the full existing step list is replaced (see
 * router-level comment above) — not merged.
 *
 * `isActive` is still accepted here ONLY as a pause (false) — never as an
 * activation path (true) unless the sequence has already been approved at
 * least once (status currently 'active' or 'paused', i.e. a resume). This
 * keeps a plain PATCH from ever being used to skip the real
 * submit-for-approval -> approvals-decision activation path for a
 * draft/pending_approval/archived/completed sequence (see /pause,/resume
 * below for the ordinary dedicated actions — this fallback exists only for
 * API callers still using the pre-existing isActive field).
 */
sequencesRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const body = updateSequenceSchema.parse(req.body);
    if (Object.keys(body).length === 0) {
      throw Errors.badRequest("At least one field is required");
    }

    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    let isActive = body.isActive ?? null;
    if (isActive === true && !["active", "paused"].includes(existing.status)) {
      throw Errors.conflict(
        "This sequence has not been approved yet — submit it for approval instead of activating it directly.",
      );
    }

    const result = await req.tenantDb!.query(
      `UPDATE sequences
       SET name = COALESCE($3, name),
           description = COALESCE($4, description),
           objective = COALESCE($5, objective),
           campaign_id = COALESCE($6, campaign_id),
           target_icp_profile_id = COALESCE($7, target_icp_profile_id),
           is_active = COALESCE($8, is_active),
           status = CASE WHEN $8 = true THEN 'active' WHEN $8 = false AND status = 'active' THEN 'paused' ELSE status END
       WHERE id = $1 AND tenant_id = $2
       RETURNING ${SEQUENCE_COLUMNS}`,
      [
        sequenceId,
        req.tenantId,
        body.name ?? null,
        body.description ?? null,
        body.objective ?? null,
        body.campaignId ?? null,
        body.targetIcpProfileId ?? null,
        isActive,
      ],
    );

    const steps =
      body.steps !== undefined ? await replaceSteps(req.tenantDb!, req.tenantId!, sequenceId, body.steps) : undefined;

    res.json(steps !== undefined ? { sequence: result.rows[0], steps } : { sequence: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** DELETE /api/v1/tenants/:tenantId/projects/:projectId/sequences/:id */
sequencesRouter.delete("/:id", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    await req.tenantDb!.query("DELETE FROM sequences WHERE id = $1 AND tenant_id = $2", [sequenceId, req.tenantId]);

    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/:id/submit-for-approval
 *
 * draft -> pending_approval, creating a real approvals row (sequence_id —
 * see 713_outreach_sequences_workspace.sql) resolved generically by
 * routes/approvals.ts's decision route, exactly mirroring campaigns.ts's
 * own submit-for-approval handler.
 */
sequencesRouter.post("/:id/submit-for-approval", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);

    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    if (existing.status !== "draft") {
      throw Errors.conflict("Only a draft sequence can be submitted for approval");
    }
    const stepCount = await req.tenantDb!.query("SELECT count(*)::int AS count FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2", [
      sequenceId,
      req.tenantId,
    ]);
    if (stepCount.rows[0].count === 0) {
      throw Errors.badRequest("Add at least one step before submitting this sequence for approval");
    }

    const updated = await req.tenantDb!.query(
      `UPDATE sequences SET status = 'pending_approval'
       WHERE id = $1 AND tenant_id = $2 AND status = 'draft'
       RETURNING ${SEQUENCE_COLUMNS}`,
      [sequenceId, req.tenantId],
    );
    if (updated.rowCount === 0) throw Errors.conflict("Only a draft sequence can be submitted for approval");

    const approval = await req.tenantDb!.query(
      `INSERT INTO approvals (tenant_id, sequence_id, requested_by, reason)
       VALUES ($1, $2, $3, $4)
       RETURNING id, sequence_id, status, requested_by, requested_at`,
      [req.tenantId, sequenceId, req.userId, `Sequence "${existing.name}" submitted for approval`],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'sequence.submitted_for_approval', 'sequence', $3, $4::jsonb)`,
      [req.tenantId, req.userId, sequenceId, JSON.stringify({ approvalId: approval.rows[0].id })],
    );

    await notifyTenantOwnersAndAdmins({
      client: req.tenantDb!,
      tenantId: req.tenantId!,
      excludeUserId: req.userId,
      type: "sequence.submitted_for_approval",
      title: "Sequence awaiting your approval",
      body: `Sequence "${existing.name}" was submitted for approval.`,
      linkUrl: `/tenants/${req.tenantId}/projects/${projectId}/follow-ups/${sequenceId}`,
    });

    res.status(201).json({ sequence: updated.rows[0], approval: approval.rows[0] });
  } catch (err) {
    next(err);
  }
});

const ARCHIVABLE_STATUSES = ["draft", "paused", "completed"] as const;

/**
 * Every sequence lifecycle transition below (pause/resume/complete/archive/
 * duplicate) writes an audit_events row, same convention as .generated and
 * .submitted_for_approval above — these previously wrote nothing, which
 * left a gap in a tenant's own audit trail for who paused/resumed/completed/
 * archived/duplicated a live outreach sequence and when.
 */
async function writeSequenceAuditEvent(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  userId: string | undefined,
  action: string,
  sequenceId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> {
  await tenantDb.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'user', $2, $3, 'sequence', $4, $5::jsonb)`,
    [tenantId, userId ?? null, action, sequenceId, JSON.stringify(metadata)],
  );
}

/** POST .../sequences/:id/pause — active -> paused. Enrollments are untouched; advanceDueEnrollments only ever selects rows whose sequence s.is_active = true, so pausing simply stops all future step processing for every enrollment at once. */
sequencesRouter.post("/:id/pause", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    if (existing.status !== "active") throw Errors.conflict("Only an active sequence can be paused");

    const result = await req.tenantDb!.query(
      `UPDATE sequences SET status = 'paused', is_active = false WHERE id = $1 AND tenant_id = $2 RETURNING ${SEQUENCE_COLUMNS}`,
      [sequenceId, req.tenantId],
    );
    await writeSequenceAuditEvent(req.tenantDb!, req.tenantId!, req.userId, "sequence.paused", sequenceId);
    res.json({ sequence: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** POST .../sequences/:id/resume — paused -> active. No new approval required: resuming a previously-approved sequence is an operational action, not a new content decision. */
sequencesRouter.post("/:id/resume", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    if (existing.status !== "paused") throw Errors.conflict("Only a paused sequence can be resumed");

    const result = await req.tenantDb!.query(
      `UPDATE sequences SET status = 'active', is_active = true WHERE id = $1 AND tenant_id = $2 RETURNING ${SEQUENCE_COLUMNS}`,
      [sequenceId, req.tenantId],
    );
    await writeSequenceAuditEvent(req.tenantDb!, req.tenantId!, req.userId, "sequence.resumed", sequenceId);
    res.json({ sequence: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** POST .../sequences/:id/complete — active|paused -> completed (a human says "this run is done"; nothing auto-detects this). */
sequencesRouter.post("/:id/complete", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    if (!["active", "paused"].includes(existing.status)) throw Errors.conflict("Only an active or paused sequence can be marked complete");

    const result = await req.tenantDb!.query(
      `UPDATE sequences SET status = 'completed', is_active = false WHERE id = $1 AND tenant_id = $2 RETURNING ${SEQUENCE_COLUMNS}`,
      [sequenceId, req.tenantId],
    );
    await writeSequenceAuditEvent(req.tenantDb!, req.tenantId!, req.userId, "sequence.completed", sequenceId);
    res.json({ sequence: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** POST .../sequences/:id/archive — draft|paused|completed -> archived (hides it from the default list view; an active sequence must be paused first, so archiving never silently stops live execution through a different button than Pause). */
sequencesRouter.post("/:id/archive", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    if (!(ARCHIVABLE_STATUSES as readonly string[]).includes(existing.status)) {
      throw Errors.conflict("Pause this sequence before archiving it, or archive a draft/completed one directly");
    }

    const result = await req.tenantDb!.query(
      `UPDATE sequences SET status = 'archived', is_active = false WHERE id = $1 AND tenant_id = $2 RETURNING ${SEQUENCE_COLUMNS}`,
      [sequenceId, req.tenantId],
    );
    await writeSequenceAuditEvent(req.tenantDb!, req.tenantId!, req.userId, "sequence.archived", sequenceId);
    res.json({ sequence: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** POST .../sequences/:id/duplicate — copies the sequence's name/description/objective/steps (never its enrollments) into a brand-new 'draft' sequence, ready to edit and resubmit. */
sequencesRouter.post("/:id/duplicate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    const existing = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const steps = await req.tenantDb!.query(
      `SELECT ${STEP_COLUMNS} FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2 ORDER BY step_order ASC`,
      [sequenceId, req.tenantId],
    );

    const copyResult = await req.tenantDb!.query(
      `INSERT INTO sequences (tenant_id, project_id, name, description, objective, target_icp_profile_id, is_active, status)
       VALUES ($1, $2, $3, $4, $5, $6, false, 'draft')
       RETURNING ${SEQUENCE_COLUMNS}`,
      [req.tenantId, projectId, `${existing.name} (copy)`, existing.description, existing.objective, existing.target_icp_profile_id],
    );
    const copy = copyResult.rows[0];

    const copiedSteps =
      steps.rows.length > 0
        ? await replaceSteps(
            req.tenantDb!,
            req.tenantId!,
            copy.id,
            steps.rows.map((s: { step_order: number; day_offset: number; step_type: string; message_draft_variant_channel: string | null; task_instructions: string | null }) => ({
              stepOrder: s.step_order,
              dayOffset: s.day_offset,
              stepType: s.step_type as (typeof STEP_TYPES)[number],
              messageDraftVariantChannel: s.message_draft_variant_channel as (typeof DRAFT_VARIANT_CHANNELS)[number] | null,
              taskInstructions: s.task_instructions,
            })),
          )
        : [];

    await writeSequenceAuditEvent(req.tenantDb!, req.tenantId!, req.userId, "sequence.duplicated", copy.id, {
      duplicatedFromSequenceId: sequenceId,
    });
    res.status(201).json({ sequence: copy, steps: copiedSteps });
  } catch (err) {
    next(err);
  }
});

/**
 * GET .../sequences/:id/eligible-leads
 *
 * Lead picker for the Enroll Leads workflow: real filters (ICP match,
 * minimum score, lead status, campaign membership, name/company/email
 * search) over this project's real leads, with an honest eligible/excluded
 * verdict + reasons per lead — reusing lib/suppression.ts's
 * checkSendEligibility() (the same gate advanceSequences.ts itself
 * consults at send time), never a second, divergent eligibility check.
 * Never silently returns "all CRM leads" — every row states why it would or
 * would not be enrollable right now.
 */
sequencesRouter.get("/:id/eligible-leads", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    const query = eligibleLeadsQuerySchema.parse(req.query);

    const stepTypes = await req.tenantDb!.query("SELECT DISTINCT step_type FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2", [
      sequenceId,
      req.tenantId,
    ]);
    const hasEmailStep = stepTypes.rows.some((r: { step_type: string }) => r.step_type === "email" || r.step_type === "follow_up_email");

    const conditions = ["l.tenant_id = $1", "l.project_id = $2"];
    const params: unknown[] = [req.tenantId, projectId];
    if (query.status) {
      params.push(query.status);
      conditions.push(`l.status = $${params.length}`);
    }
    if (query.q) {
      params.push(`%${query.q}%`);
      conditions.push(`(l.name ILIKE $${params.length} OR l.company ILIKE $${params.length} OR l.email ILIKE $${params.length})`);
    }
    if (query.campaignId) {
      params.push(query.campaignId);
      conditions.push(
        `EXISTS (SELECT 1 FROM campaign_members cm WHERE cm.lead_id = l.id AND cm.tenant_id = l.tenant_id AND cm.campaign_id = $${params.length} AND cm.status = 'active')`,
      );
    }
    if (query.icpProfileId) {
      params.push(query.icpProfileId);
      conditions.push(
        `EXISTS (SELECT 1 FROM icp_match_scores ims WHERE ims.lead_id = l.id AND ims.tenant_id = l.tenant_id AND ims.icp_profile_id = $${params.length})`,
      );
    }
    params.push(query.pageSize);
    const pageSizeParamIndex = params.length;

    const leadsResult = await req.tenantDb!.query(
      `SELECT l.id, l.name, l.email, l.company, l.status, l.created_at, ls.total_score
       FROM leads l
       LEFT JOIN lead_scores ls ON ls.lead_id = l.id AND ls.tenant_id = l.tenant_id AND ls.project_id = l.project_id
       WHERE ${conditions.join(" AND ")} ${query.minScore !== undefined ? `AND ls.total_score >= ${Number(query.minScore)}` : ""}
       ORDER BY l.created_at DESC
       LIMIT $${pageSizeParamIndex}`,
      params,
    );

    const alreadyEnrolledResult = await req.tenantDb!.query(
      "SELECT lead_id FROM sequence_enrollments WHERE tenant_id = $1 AND sequence_id = $2",
      [req.tenantId, sequenceId],
    );
    const alreadyEnrolledIds = new Set(alreadyEnrolledResult.rows.map((r: { lead_id: string }) => r.lead_id));

    const leads = [];
    let eligibleCount = 0;
    let excludedCount = 0;
    for (const row of leadsResult.rows) {
      const reasons: string[] = [];
      if (alreadyEnrolledIds.has(row.id)) {
        reasons.push("already_enrolled");
      } else if (hasEmailStep) {
        if (!row.email) {
          reasons.push("no_email_address");
        } else {
          const eligibility = await checkSendEligibility(req.tenantDb!, req.tenantId!, {
            leadId: row.id,
            email: row.email,
            channel: "email",
          });
          if (!eligibility.eligible) reasons.push(...eligibility.blockReasons);
        }
      }
      const eligible = reasons.length === 0;
      if (eligible) eligibleCount += 1;
      else excludedCount += 1;
      leads.push({
        id: row.id,
        name: row.name,
        email: row.email,
        company: row.company,
        status: row.status,
        score: row.total_score === null ? null : Number(row.total_score),
        eligible,
        reasons,
      });
    }

    res.json({ leads, eligibleCount, excludedCount });
  } catch (err) {
    next(err);
  }
});

/**
 * GET .../sequences/:id/activity
 *
 * Chronological activity feed for the detail page's Activity tab, composed
 * from the real tables that already record sequence-related events —
 * lead_replies, crm_tasks (sequence_enrollment_id set), and enrollment
 * status changes — rather than a new, separate log table. No persistent
 * "email/WhatsApp actually sent" row exists in this schema (see /overview's
 * comment), so send events are not included here — this is stated
 * honestly, never faked.
 */
sequencesRouter.get("/:id/activity", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse(req.params.id);
    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM (
         SELECT 'reply'::text AS type, lr.received_at AS occurred_at, l.id AS lead_id, l.name AS lead_name,
                lr.classification AS detail
         FROM lead_replies lr
         JOIN leads l ON l.id = lr.lead_id AND l.tenant_id = lr.tenant_id
         JOIN sequence_enrollments se ON se.lead_id = l.id AND se.tenant_id = l.tenant_id
         WHERE se.tenant_id = $1 AND se.sequence_id = $2

         UNION ALL

         SELECT 'task_created'::text AS type, ct.created_at AS occurred_at, l.id AS lead_id, l.name AS lead_name,
                ct.title AS detail
         FROM crm_tasks ct
         JOIN sequence_enrollments se ON se.id = ct.sequence_enrollment_id AND se.tenant_id = ct.tenant_id
         JOIN leads l ON l.id = ct.lead_id AND l.tenant_id = ct.tenant_id
         WHERE se.tenant_id = $1 AND se.sequence_id = $2

         UNION ALL

         SELECT 'enrollment_stopped'::text AS type, se.stopped_at AS occurred_at, l.id AS lead_id, l.name AS lead_name,
                se.status AS detail
         FROM sequence_enrollments se
         JOIN leads l ON l.id = se.lead_id AND l.tenant_id = se.tenant_id
         WHERE se.tenant_id = $1 AND se.sequence_id = $2 AND se.stopped_at IS NOT NULL
       ) events
       ORDER BY occurred_at DESC
       LIMIT 200`,
      [req.tenantId, sequenceId],
    );

    res.json({ activity: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/advance
 *
 * Manually-triggerable "tick" of the sequence engine (lib/advanceSequences.ts)
 * for this tenant/project. There is no cron/scheduler wired up to call this
 * automatically yet — a future scheduled job should call it periodically.
 * Registered on sequencesRouter (not sequenceEnrollmentsRouter) since it
 * operates across every sequence in the project, not one sequence/enrollment.
 */
sequencesRouter.post("/advance", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const result = await advanceDueEnrollments(req.tenantDb!, req.tenantId!, projectId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects/:projectId/sequences/:sequenceId/enrollments */
sequenceEnrollmentsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse((req.params as Record<string, string>).sequenceId);
    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const result = await req.tenantDb!.query(
      `SELECT ${ENROLLMENT_COLUMNS} FROM sequence_enrollments
       WHERE tenant_id = $1 AND sequence_id = $2
       ORDER BY created_at DESC
       LIMIT 500`,
      [req.tenantId, sequenceId],
    );
    res.json({ enrollments: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/:sequenceId/enrollments
 *
 * Enrolls a lead, active, at step 0. Also closes a real gap (Phase 6a):
 * qualification scoring previously had no effect on sequence cadence at all.
 * This reuses the SAME qualification concept leadPromotion.ts's
 * evaluateQualification() already established for CRM promotion (a lead's
 * current leads.status + lead_scores.total_score) to set this enrollment's
 * cadence_multiplier via computeCadenceMultiplier() — a well-qualified or
 * high-scoring lead gets every sequence_steps.day_offset fired sooner
 * (advanceSequences.ts's due-check multiplies by this), a not-yet-qualified
 * or not-yet-scored lead keeps the sequence's normal, authored cadence
 * (multiplier 1). This is a one-time snapshot at enrollment time, not a
 * live re-pacing as the score changes later (see the migration's header
 * comment for why that's a deliberate, separate scope choice).
 *
 * Also enforces real enrollment eligibility (Outreach Automation Workspace
 * section 6): a sequence with at least one email/follow_up_email step may
 * not enroll a lead with no email address, or one that checkSendEligibility
 * (lib/suppression.ts — the SAME gate advanceSequences.ts consults at send
 * time) reports blocked (suppressed/unsubscribed/bounced/consent-required).
 * Phone/WhatsApp-channel suppression is still enforced only at send time, as
 * before — this route has no reliable phone number for a lead at enrollment
 * time (phone lives on `contacts`, not `leads`; see advanceSequences.ts's
 * own comment on this) to check against honestly. A sequence with no email
 * step skips this check entirely — nothing to enforce yet.
 *
 * Core Hardening Sprint Priority 1: ALSO enforces the strict Stage 5
 * qualification gate (lib/leadQualification.ts's checkLeadQualificationGate)
 * for any lead that originated from Stage 5 Discovery — see that function's
 * own header comment for exactly which leads this does and doesn't apply to.
 */
sequenceEnrollmentsRouter.post("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse((req.params as Record<string, string>).sequenceId);
    const body = enrollSchema.parse(req.body);
    const sequence = await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);
    // Gap closed (Stage 7 hardening): enrollment was previously gated only on
    // the lead's own qualification, never on the sequence's own approval
    // status — a still-draft or pending-approval sequence (never reviewed by
    // a human) could silently accumulate real enrollments. advanceSequences.ts
    // already refuses to ever execute a step for a non-active sequence
    // (s.is_active = true), so this never caused a real send, but it let
    // enrollment counts build up against content nobody signed off on.
    // 'paused' is intentionally allowed: a sequence that was active, got
    // paused, and will be resumed should still accept new enrollments.
    if (sequence.status !== "active" && sequence.status !== "paused") {
      throw Errors.conflict("This sequence must be approved and active (or paused) before leads can be enrolled in it");
    }

    const lead = await req.tenantDb!.query(
      "SELECT status, email, custom_fields FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
      [body.leadId, req.tenantId, projectId],
    );
    if (lead.rowCount === 0) throw Errors.notFound("Lead not found in this project");

    // App-layer guard in addition to the DB's UNIQUE (sequence_id, lead_id)
    // constraint (048_create_sequence_enrollments.sql): gives a friendly 409
    // instead of surfacing a raw constraint-violation error.
    const existing = await req.tenantDb!.query(
      "SELECT 1 FROM sequence_enrollments WHERE tenant_id = $1 AND sequence_id = $2 AND lead_id = $3",
      [req.tenantId, sequenceId, body.leadId],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw Errors.conflict("This lead is already enrolled in this sequence");
    }

    // Core Hardening Sprint Priority 1: the strict Stage 5 qualification
    // gate (verified company / relevant decision-maker / usable verified
    // contact — lib/leadQualification.ts) was real but never actually
    // enforced here — only a separate, score-based cadence calculation
    // below. A lead that originated from Stage 5 Discovery (carries
    // custom_fields.discoveredOrganizationId) must have a real 'qualified'
    // or 'promoted' qualified_leads row before it can be enrolled; a
    // manually-created/public-widget/survey lead (no such marker) is exempt,
    // since it was never part of that qualification population at all.
    const qualificationGate = await checkLeadQualificationGate(req.tenantDb!, req.tenantId!, lead.rows[0].custom_fields);
    if (qualificationGate.gated && !qualificationGate.qualified) {
      throw Errors.badRequest(
        `This prospect has not passed the required qualification checks and cannot be enrolled in outreach: ${qualificationGate.reasons.join(" ")}`,
      );
    }

    const stepTypes = await req.tenantDb!.query("SELECT step_type FROM sequence_steps WHERE sequence_id = $1 AND tenant_id = $2", [
      sequenceId,
      req.tenantId,
    ]);
    const hasEmailStep = stepTypes.rows.some((r: { step_type: string }) => r.step_type === "email" || r.step_type === "follow_up_email");
    if (hasEmailStep) {
      const email = lead.rows[0].email as string | null;
      if (!email) {
        throw Errors.badRequest("This sequence includes an email step, but this lead has no email address on file.");
      }
      const eligibility = await checkSendEligibility(req.tenantDb!, req.tenantId!, { leadId: body.leadId, email, channel: "email" });
      if (!eligibility.eligible) {
        throw Errors.badRequest(`This lead cannot be enrolled: ${eligibility.blockReasons.join(", ")}.`);
      }
    }

    const scoreResult = await req.tenantDb!.query<LeadScoreRow>(
      "SELECT total_score FROM lead_scores WHERE lead_id = $1 AND tenant_id = $2 AND project_id = $3",
      [body.leadId, req.tenantId, projectId],
    );
    const qualification = evaluateQualification(lead.rows[0], scoreResult.rows[0] ?? null);
    const cadence = computeCadenceMultiplier(qualification);

    const result = await req.tenantDb!.query(
      `INSERT INTO sequence_enrollments (tenant_id, sequence_id, lead_id, status, current_step_order, cadence_multiplier)
       VALUES ($1, $2, $3, 'active', 0, $4)
       RETURNING ${ENROLLMENT_COLUMNS}`,
      [req.tenantId, sequenceId, body.leadId, cadence.multiplier],
    );

    res.status(201).json({ enrollment: result.rows[0], cadence });
  } catch (err) {
    next(err);
  }
});

/**
 * POST .../enrollments/:id/prepare-draft
 *
 * "Prepare messages" (Outreach Automation Workspace approval workflow): an
 * explicit, user-triggered action (never automatic on enroll — see
 * lib/sequenceDrafts.ts's header comment for why) that generates one real,
 * evidence-grounded message_drafts row (all 4 channel variants) for this
 * enrollment's lead, reusing the exact same drafting pipeline
 * routes/messaging.ts already uses. The draft starts as 'draft' status —
 * still requires the existing submit-for-approval + decision flow
 * (routes/messaging.ts) before it is ever eligible to send. Idempotent:
 * calling this again for an enrollment that already has a non-rejected
 * draft returns that existing draft rather than creating a duplicate.
 */
sequenceEnrollmentsRouter.post("/:id/prepare-draft", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse((req.params as Record<string, string>).sequenceId);
    const enrollmentId = z.string().uuid().parse(req.params.id);
    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const existing = await req.tenantDb!.query(`SELECT 1 FROM sequence_enrollments WHERE id = $1 AND tenant_id = $2 AND sequence_id = $3`, [
      enrollmentId,
      req.tenantId,
      sequenceId,
    ]);
    if (existing.rowCount === 0) throw Errors.notFound("Enrollment not found");

    const result = await prepareDraftForEnrollment(req.tenantDb!, req.tenantId!, projectId, enrollmentId, req.userId ?? null);
    res.status(result.alreadyExisted ? 200 : 201).json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/sequences/:sequenceId/enrollments/:id/stop
 *
 * This is the real, working stop mechanism (roadmap item 10: "Stop the
 * sequence automatically on a reply, an unsubscribe, a bounce, or a booked
 * meeting"). *Automatic* triggering — i.e. a real inbound reply, bounce
 * webhook, or meeting-booking event actually calling this endpoint — is for
 * whichever future piece ingests those events to wire up; this endpoint
 * itself is fully functional today, just not yet auto-invoked by a live
 * inbox/calendar integration.
 */
sequenceEnrollmentsRouter.post("/:id/stop", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const sequenceId = z.string().uuid().parse((req.params as Record<string, string>).sequenceId);
    const enrollmentId = z.string().uuid().parse(req.params.id);
    const body = stopSchema.parse(req.body);

    await loadSequenceOr404(req.tenantDb!, req.tenantId!, projectId, sequenceId);

    const existing = await req.tenantDb!.query(
      `SELECT ${ENROLLMENT_COLUMNS} FROM sequence_enrollments WHERE id = $1 AND tenant_id = $2 AND sequence_id = $3`,
      [enrollmentId, req.tenantId, sequenceId],
    );
    if (existing.rowCount === 0) throw Errors.notFound("Enrollment not found");
    if (existing.rows[0].status !== "active") {
      throw Errors.conflict("Only an active enrollment can be stopped");
    }

    const newStatus = STOP_REASON_TO_STATUS[body.reason];
    const result = await req.tenantDb!.query(
      `UPDATE sequence_enrollments
       SET status = $4, stopped_at = now()
       WHERE id = $1 AND tenant_id = $2 AND sequence_id = $3 AND status = 'active'
       RETURNING ${ENROLLMENT_COLUMNS}`,
      [enrollmentId, req.tenantId, sequenceId, newStatus],
    );
    if (result.rowCount === 0) throw Errors.conflict("Only an active enrollment can be stopped");

    res.json({ enrollment: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
