import type { PoolClient } from "pg";
import { logger } from "./logger.js";
import type { WorkflowNode } from "./workflowEngine.js";

/**
 * workflowTemplates.ts — Stage 6 Phase 7 "ready-made workflows". Seeds 3
 * genuinely usable workflow_definitions rows for a brand-new project,
 * wired to the real event triggers emitWorkflowEvent() already fires
 * (workflowEvents.ts: "lead_captured" from leadIngestion.ts, "segment_joined"
 * from audienceSegments.ts) and the real action executors workflowEngine.ts
 * already implements (create_task, send_sequence_email, notify) — nothing
 * new is added to the engine itself.
 *
 * Each template that sends an email (1 and 2) first needs a REAL sequence
 * to point `send_sequence_email`'s config.sequenceId at — a workflow_definitions
 * row is useless with a sequenceId pointing nowhere. Those sequences are
 * created here as genuine, ordinary 'draft' rows (is_active=false), the
 * exact same shape POST .../sequences creates — so a human must still
 * review and approve them (same "never bypass approval" discipline as
 * every other send path in this codebase) before the template's email step
 * can ever actually fire; until approved, that one step honestly fails
 * (sendSequenceEmail's own "no active sequence found" check) while the
 * template's task-creation step(s) still run, since task creation is
 * ordered FIRST in every template below for exactly that reason.
 *
 * Idempotent: re-running this for a project that already has these
 * definitions (matched by name) is a no-op for each one individually,
 * matching onboarding.ts's own "already existed, left untouched" convention.
 */

interface SeedResult {
  created: string[];
  alreadyExisted: string[];
}

async function findOrCreateDraftSequence(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  name: string,
  description: string,
  emailStep: { instructions: string },
): Promise<string> {
  const existing = await tenantDb.query<{ id: string }>(
    `SELECT id FROM sequences WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
    [tenantId, projectId, name],
  );
  if ((existing.rowCount ?? 0) > 0) return existing.rows[0].id;

  const inserted = await tenantDb.query<{ id: string }>(
    `INSERT INTO sequences (tenant_id, project_id, name, description, is_active, status)
     VALUES ($1, $2, $3, $4, false, 'draft')
     RETURNING id`,
    [tenantId, projectId, name, description],
  );
  const sequenceId = inserted.rows[0].id;

  await tenantDb.query(
    `INSERT INTO sequence_steps (tenant_id, sequence_id, step_order, day_offset, step_type, task_instructions)
     VALUES ($1, $2, 0, 0, 'email', $3)`,
    [tenantId, sequenceId, emailStep.instructions],
  );

  return sequenceId;
}

async function createDefinitionIfMissing(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
  name: string,
  triggerConfig: Record<string, unknown>,
  nodes: WorkflowNode[],
): Promise<"created" | "already_existed"> {
  const existing = await tenantDb.query(
    `SELECT 1 FROM workflow_definitions WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
    [tenantId, projectId, name],
  );
  if ((existing.rowCount ?? 0) > 0) return "already_existed";

  await tenantDb.query(
    `INSERT INTO workflow_definitions (tenant_id, project_id, name, trigger_type, trigger_config, nodes, status)
     VALUES ($1, $2, $3, 'event', $4::jsonb, $5::jsonb, 'active')`,
    [tenantId, projectId, name, JSON.stringify(triggerConfig), JSON.stringify(nodes)],
  );
  return "created";
}

/**
 * Seeds the 3 default workflow templates for one project. Safe to call
 * more than once (e.g. retried onboarding) — each template and each
 * supporting sequence is created only if missing, never duplicated.
 */
export async function seedDefaultWorkflowTemplates(
  tenantDb: PoolClient,
  tenantId: string,
  projectId: string,
): Promise<SeedResult> {
  const created: string[] = [];
  const alreadyExisted: string[] = [];

  try {
    // Template 1: New lead captured -> create a follow-up task -> attempt
    // the welcome email (task first, so the follow-up is created even
    // before anyone approves the welcome sequence).
    const welcomeSequenceId = await findOrCreateDraftSequence(
      tenantDb,
      tenantId,
      projectId,
      "Workflow template: Welcome email",
      "Auto-created by the 'New lead captured' workflow template. Review and approve to let it actually send.",
      { instructions: "Send a short welcome email introducing the business and inviting a reply." },
    );
    const t1 = await createDefinitionIfMissing(
      tenantDb,
      tenantId,
      projectId,
      "New lead captured → welcome email → follow-up task",
      { eventName: "lead_captured" },
      [
        {
          key: "create_followup_task",
          type: "action",
          config: {
            actionType: "create_task",
            taskType: "follow_up",
            title: "Follow up with new lead",
            instructions: "A new lead was just captured. Reach out personally once the automated welcome email has gone out.",
          },
          next: "send_welcome_email",
        },
        {
          key: "send_welcome_email",
          type: "action",
          config: { actionType: "send_sequence_email", sequenceId: welcomeSequenceId },
          next: null,
        },
      ],
    );
    (t1 === "created" ? created : alreadyExisted).push("New lead captured → welcome email → follow-up task");

    // Template 2: High-intent lead -> notify owner -> request approval (a
    // real CRM task) -> start outreach sequence.
    const highIntentSequenceId = await findOrCreateDraftSequence(
      tenantDb,
      tenantId,
      projectId,
      "Workflow template: High-intent outreach",
      "Auto-created by the 'High-intent lead' workflow template. Review and approve to let it actually send.",
      { instructions: "A high-intent outreach email referencing the lead's real engagement signals." },
    );
    const t2 = await createDefinitionIfMissing(
      tenantDb,
      tenantId,
      projectId,
      "High-intent lead → notify owner → approve → start outreach",
      { eventName: "segment_joined", segmentKey: "high_intent_leads" },
      [
        {
          key: "notify_owner",
          type: "action",
          config: {
            actionType: "notify",
            type: "lead.high_intent",
            title: "A lead just became high-intent",
            body: "Review this lead and approve outreach for it.",
          },
          next: "request_approval_task",
        },
        {
          key: "request_approval_task",
          type: "action",
          config: {
            actionType: "create_task",
            taskType: "review_reply",
            title: "Approve outreach for high-intent lead",
            instructions: "This lead crossed the high-intent threshold. Review and approve the outreach sequence draft before it sends.",
          },
          next: "start_outreach_sequence",
        },
        {
          key: "start_outreach_sequence",
          type: "action",
          config: { actionType: "send_sequence_email", sequenceId: highIntentSequenceId },
          next: null,
        },
      ],
    );
    (t2 === "created" ? created : alreadyExisted).push("High-intent lead → notify owner → approve → start outreach");

    // Template 3: Customer inactive -> create a re-engagement task -> a
    // second task asking a human to prepare (and get approved) a nurture
    // message. Deliberately two human tasks, not an auto-send: "prepare an
    // approved nurture message" (the spec's own wording) describes a
    // drafting step, not an automated send.
    const t3 = await createDefinitionIfMissing(
      tenantDb,
      tenantId,
      projectId,
      "Customer inactive → re-engagement task → prepare nurture message",
      { eventName: "segment_joined", segmentKey: "inactive_customers" },
      [
        {
          key: "create_reengagement_task",
          type: "action",
          config: {
            actionType: "create_task",
            taskType: "follow_up",
            title: "Re-engage inactive customer",
            instructions: "This customer has gone inactive. Reach out to understand why and see if they need help.",
          },
          next: "prepare_nurture_message_task",
        },
        {
          key: "prepare_nurture_message_task",
          type: "action",
          config: {
            actionType: "create_task",
            taskType: "other",
            title: "Prepare an approved nurture message",
            instructions: "Draft a re-engagement message for this customer and submit it for approval before sending.",
          },
          next: null,
        },
      ],
    );
    (t3 === "created" ? created : alreadyExisted).push("Customer inactive → re-engagement task → prepare nurture message");
  } catch (err) {
    // Never let template seeding block project creation — same "runOptional"
    // convention this codebase already uses elsewhere for non-critical,
    // best-effort setup steps.
    logger.warn({ err, tenantId, projectId }, "seedDefaultWorkflowTemplates: failed partway through, continuing");
  }

  return { created, alreadyExisted };
}
