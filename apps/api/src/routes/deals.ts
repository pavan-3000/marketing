import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import {
  DEAL_STAGES,
  TERMINAL_DEAL_STAGES,
  STAGE_STALL_THRESHOLD_DAYS,
  assertActiveTenantMember,
  assertValidDealStageTransition,
  checkStalledDeals,
  type DealStage,
} from "../lib/salesPipeline.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/deals
 *
 * Sales Conversion Agent (roadmap items 6/7): the real sales pipeline
 * (`deals`, packages/db/migrations/278_create_deals.sql) plus lead
 * assignment (`lead_assignments`,
 * packages/db/migrations/279_create_lead_assignments.sql). Both tables are
 * tenant/project-scoped and real RLS-protected
 * (283_enable_rls_sales_conversion.sql); every number here is a real SQL
 * read/write, nothing fabricated.
 *
 * Lead assignment lives in this same router (rather than a separate route
 * file) since it is a thin adjunct to the sales pipeline, not an
 * independent feature — same "don't invent a parallel structure" reasoning
 * as sequenceEnrollmentsRouter being nested inside sequencesRouter.
 */
export const dealsRouter = Router({ mergeParams: true });
dealsRouter.use(requireAuth, requireTenantMembership);

// name/currency/description/productService/companyId/contactId/
// sourceCampaignId: added by packages/db/migrations/
// 714_add_sales_conversion_workspace_fields_to_deals.sql (Growth Journey
// Stage 9, "Sales Conversion" workspace) — see that migration's header for
// why these are additive columns on this SAME table rather than a second
// deal-like entity.
const DEAL_COLUMNS = `id, tenant_id, project_id, lead_id, stage, name, currency, description, product_service,
       company_id, contact_id, source_campaign_id, value_amount, expected_close_date, owner_user_id, created_by,
       lost_reason, won_reason, stage_changed_at, created_at, updated_at`;
const ASSIGNMENT_COLUMNS = `id, tenant_id, project_id, lead_id, assigned_user_id, assigned_by, assigned_at, created_at`;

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

async function assertLeadInProject(req: Request, projectId: string, leadId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3", [
    leadId,
    req.tenantId,
    projectId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Lead not found");
}

/** Shared existence checks for the new optional company/contact/campaign
 * attribution fields — same "verify it's a real row in this tenant/project
 * before linking" convention as assertLeadInProject above. */
async function assertCompanyInProject(req: Request, projectId: string, companyId: string) {
  const r = await req.tenantDb!.query(
    "SELECT 1 FROM companies WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
    [companyId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Company not found");
}

async function assertContactInProject(req: Request, projectId: string, contactId: string) {
  const r = await req.tenantDb!.query(
    "SELECT 1 FROM contacts WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
    [contactId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Contact not found");
}

async function assertCampaignInProject(req: Request, projectId: string, campaignId: string) {
  const r = await req.tenantDb!.query(
    "SELECT 1 FROM campaigns WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
    [campaignId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Campaign not found");
}

async function loadDealOr404(req: Request, projectId: string, dealId: string) {
  const r = await req.tenantDb!.query(
    `SELECT ${DEAL_COLUMNS} FROM deals WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [dealId, req.tenantId, projectId],
  );
  if (r.rowCount === 0) throw Errors.notFound("Deal not found");
  return r.rows[0];
}

const createDealSchema = z.object({
  leadId: z.string().uuid(),
  stage: z.enum(DEAL_STAGES).default("new_lead"),
  valueAmount: z.number().nonnegative().max(999_999_999.99).optional(),
  expectedCloseDate: z.string().date().optional(),
  ownerUserId: z.string().uuid().optional(),
  // Sales Conversion workspace fields (713_add_sales_conversion_workspace_
  // fields_to_deals.sql) — all optional, so every existing caller of this
  // endpoint (including every existing test) keeps working unchanged.
  name: z.string().trim().min(1).max(500).optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  description: z.string().trim().max(10_000).optional(),
  productService: z.string().trim().max(500).optional(),
  companyId: z.string().uuid().optional(),
  contactId: z.string().uuid().optional(),
  sourceCampaignId: z.string().uuid().optional(),
});

// Every non-terminal real deal stage (DEAL_STAGES minus won/lost) — the
// honest default "active stage" set a brand-new tenant's pipeline setup
// activates with, before any customization.
const NON_TERMINAL_DEAL_STAGES = DEAL_STAGES.filter((s) => !TERMINAL_DEAL_STAGES.has(s));

const activatePipelineSetupSchema = z.object({
  // A subset of the SAME real DEAL_STAGES values (never a new/duplicated
  // stage definition) — which non-terminal stages this business actually
  // wants to see on its Kanban. Optional: omitting it just activates the
  // full default set.
  stageKeys: z.array(z.enum(DEAL_STAGES)).min(1).optional(),
});

/**
 * GET /deals/pipeline-setup — Growth Journey Stage 8/9 fix section 2/6:
 * whether this project's sales pipeline has been reviewed/activated yet.
 * Backed by sales_pipeline_setup (packages/db/migrations/
 * 730_create_sales_pipeline_setup.sql) — a real, one-row-per-project,
 * persisted fact, distinct from "a deal exists" (apps/api/src/lib/
 * journeyStages.ts's salesConversionSignal reads this exact table for its
 * "sales setup completed" concept).
 */
dealsRouter.get("/pipeline-setup", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query<{
      active_stage_keys: string[];
      activated_by: string | null;
      activated_at: string;
    }>(
      `SELECT active_stage_keys, activated_by, activated_at FROM sales_pipeline_setup
       WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
    );
    const row = result.rows[0] ?? null;

    res.json({
      activated: row !== null,
      activatedAt: row?.activated_at ?? null,
      activatedBy: row?.activated_by ?? null,
      activeStageKeys: row?.active_stage_keys ?? NON_TERMINAL_DEAL_STAGES,
      defaultStageKeys: DEAL_STAGES,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /deals/pipeline-setup/activate — the real, persisted "I reviewed and
 * activated my sales pipeline" action (idempotent upsert: re-activating,
 * including with a different stageKeys selection, just updates the one
 * row and bumps activated_at). This is what makes basic Growth Journey
 * Stage 8/9 completion possible with zero deals/conversations/tasks yet —
 * see journeyStages.ts's salesConversionSignal "concept A" branch.
 */
dealsRouter.post("/pipeline-setup/activate", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = activatePipelineSetupSchema.parse(req.body ?? {});
    const stageKeys = body.stageKeys ?? NON_TERMINAL_DEAL_STAGES;

    const result = await req.tenantDb!.query<{
      active_stage_keys: string[];
      activated_by: string | null;
      activated_at: string;
    }>(
      `INSERT INTO sales_pipeline_setup (tenant_id, project_id, active_stage_keys, activated_by)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, project_id)
       DO UPDATE SET active_stage_keys = $3, activated_by = $4, activated_at = now()
       RETURNING active_stage_keys, activated_by, activated_at`,
      [req.tenantId, projectId, stageKeys, req.userId],
    );
    const row = result.rows[0];

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'sales_pipeline.activated', 'project', $3, $4::jsonb)`,
      [req.tenantId, req.userId, projectId, JSON.stringify({ activeStageKeys: stageKeys })],
    );

    res.json({
      activated: true,
      activatedAt: row.activated_at,
      activatedBy: row.activated_by,
      activeStageKeys: row.active_stage_keys,
      defaultStageKeys: DEAL_STAGES,
    });
  } catch (err) {
    next(err);
  }
});

const resolveLeadForContactSchema = z
  .object({
    contactId: z.string().uuid().optional(),
    companyId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(500).optional(),
  })
  .refine((b) => Boolean(b.contactId || b.companyId), {
    message: "contactId or companyId is required",
  });

/**
 * POST /deals/resolve-lead-for-contact — Growth Journey Stage 8/9 fix
 * section 3 ("create a deal from an existing CRM contact/company"). Every
 * deal in this schema REQUIRES a lead_id (278_create_deals.sql's own
 * header: "a deal only ever exists because a lead became qualified") and
 * there is deliberately no manual lead-creation endpoint today — so this is
 * the one real, minimal, additive bridge that lets a user start a deal from
 * an existing CRM contact/company that never went through Discovery, without
 * inventing a parallel "lead-less deal" shape or a second deal-like entity.
 *
 * Duplicate-prevention (spec's explicit "prevent duplicate companies/
 * contacts/deals"): if the contact already has a linked lead
 * (contacts.lead_id), that SAME lead is reused — never a second one
 * created. Only when no lead exists yet is a minimal one created, using the
 * existing leads.source='internal'/status='qualified' values (a human is
 * directly vouching for this real CRM contact, not an unqualified inbound
 * submission), linked to the SAME existing company/contact rows rather than
 * duplicating them. The caller (CreateDealDialog) then creates the deal
 * through the existing, unchanged POST /deals with the returned leadId —
 * this endpoint never creates a deal itself.
 */
dealsRouter.post("/resolve-lead-for-contact", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = resolveLeadForContactSchema.parse(req.body);

    let contact: { id: string; name: string; email: string | null; company_id: string | null; lead_id: string | null } | null =
      null;
    if (body.contactId) {
      const r = await req.tenantDb!.query<{
        id: string;
        name: string;
        email: string | null;
        company_id: string | null;
        lead_id: string | null;
      }>(`SELECT id, name, email, company_id, lead_id FROM contacts WHERE id = $1 AND tenant_id = $2 AND project_id = $3`, [
        body.contactId,
        req.tenantId,
        projectId,
      ]);
      if (r.rowCount === 0) throw Errors.notFound("Contact not found");
      contact = r.rows[0];
    }

    // Already converted — reuse the exact same lead, never create a duplicate.
    if (contact?.lead_id) {
      res.json({ leadId: contact.lead_id, reused: true });
      return;
    }

    const companyId = body.companyId ?? contact?.company_id ?? null;
    if (companyId) await assertCompanyInProject(req, projectId, companyId);

    let companyName: string | null = null;
    if (companyId) {
      const c = await req.tenantDb!.query<{ name: string }>(
        `SELECT name FROM companies WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
        [companyId, req.tenantId, projectId],
      );
      companyName = c.rows[0]?.name ?? null;
    }

    const leadName = contact?.name ?? body.name ?? null;
    const leadEmail = contact?.email ?? null;
    if (!leadName && !leadEmail) {
      throw Errors.badRequest("A contact, a name, or a company is required to start this prospect.");
    }

    const leadResult = await req.tenantDb!.query<{ id: string }>(
      `INSERT INTO leads (tenant_id, project_id, name, email, company, company_id, source, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'internal', 'qualified')
       RETURNING id`,
      [req.tenantId, projectId, leadName, leadEmail, companyName, companyId],
    );
    const leadId = leadResult.rows[0].id;

    if (contact) {
      await req.tenantDb!.query(`UPDATE contacts SET lead_id = $1 WHERE id = $2 AND tenant_id = $3`, [
        leadId,
        contact.id,
        req.tenantId,
      ]);
    }

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'lead.created_from_contact', 'lead', $3, $4::jsonb)`,
      [req.tenantId, req.userId, leadId, JSON.stringify({ contactId: body.contactId ?? null, companyId })],
    );

    res.status(201).json({ leadId, reused: false });
  } catch (err) {
    next(err);
  }
});

/** POST /deals */
dealsRouter.post("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = createDealSchema.parse(req.body);
    await assertLeadInProject(req, projectId, body.leadId);
    if (body.ownerUserId) await assertActiveTenantMember(req.tenantDb!, req.tenantId!, body.ownerUserId);
    if (body.companyId) await assertCompanyInProject(req, projectId, body.companyId);
    if (body.contactId) await assertContactInProject(req, projectId, body.contactId);
    if (body.sourceCampaignId) await assertCampaignInProject(req, projectId, body.sourceCampaignId);

    // companyId is taken exactly as given — never guessed. The dashboard's
    // "create a deal from this lead" flow already has the lead's
    // leads.company_id in hand (it fetched the lead to show it before
    // offering this form) and passes it through explicitly when present;
    // this route does not reach back into `leads` to infer one, so a caller
    // who omits companyId gets no company linked, not a silently-inferred one.
    const companyId = body.companyId ?? null;

    const result = await req.tenantDb!.query(
      `INSERT INTO deals (tenant_id, project_id, lead_id, stage, name, currency, description, product_service,
                           company_id, contact_id, source_campaign_id, value_amount, expected_close_date,
                           owner_user_id, created_by)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, 'USD'), $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING ${DEAL_COLUMNS}`,
      [
        req.tenantId,
        projectId,
        body.leadId,
        body.stage,
        body.name ?? null,
        body.currency ?? null,
        body.description ?? null,
        body.productService ?? null,
        companyId,
        body.contactId ?? null,
        body.sourceCampaignId ?? null,
        body.valueAmount ?? null,
        body.expectedCloseDate ?? null,
        body.ownerUserId ?? null,
        req.userId,
      ],
    );
    const deal = result.rows[0];

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'deal.created', 'deal', $3, $4::jsonb)`,
      [req.tenantId, req.userId, deal.id, JSON.stringify({ leadId: body.leadId, stage: body.stage })],
    );

    res.status(201).json({ deal });
  } catch (err) {
    next(err);
  }
});

/** GET /deals — filterable by stage/leadId */
dealsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const stage = typeof req.query.stage === "string" ? req.query.stage : undefined;
    if (stage) z.enum(DEAL_STAGES).parse(stage);
    const leadId = typeof req.query.leadId === "string" ? req.query.leadId : undefined;
    if (leadId) z.string().uuid().parse(leadId);

    const result = await req.tenantDb!.query(
      `SELECT ${DEAL_COLUMNS} FROM deals
       WHERE tenant_id = $1 AND project_id = $2
         AND ($3::text IS NULL OR stage = $3)
         AND ($4::uuid IS NULL OR lead_id = $4)
       ORDER BY created_at DESC
       LIMIT 200`,
      [req.tenantId, projectId, stage ?? null, leadId ?? null],
    );
    res.json({ deals: result.rows });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /deals/customers — real customers (won deals), read from the
 * `customers` VIEW (278_create_deals.sql). Explicitly filtered by
 * tenant_id/project_id here, same reasoning as that view's header comment.
 */
dealsRouter.get("/customers", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT lead_id, tenant_id, project_id, name, email, company, won_deal_id, won_deal_value, won_at
       FROM customers
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY won_at DESC
       LIMIT 200`,
      [req.tenantId, projectId],
    );
    res.json({ customers: result.rows });
  } catch (err) {
    next(err);
  }
});

const assignLeadSchema = z.object({
  leadId: z.string().uuid(),
  assignedUserId: z.string().uuid(),
});

/** POST /deals/assignments — assign (or reassign) a lead to a real tenant member */
dealsRouter.post("/assignments", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = assignLeadSchema.parse(req.body);
    await assertLeadInProject(req, projectId, body.leadId);
    await assertActiveTenantMember(req.tenantDb!, req.tenantId!, body.assignedUserId);

    const result = await req.tenantDb!.query(
      `INSERT INTO lead_assignments (tenant_id, project_id, lead_id, assigned_user_id, assigned_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${ASSIGNMENT_COLUMNS}`,
      [req.tenantId, projectId, body.leadId, body.assignedUserId, req.userId],
    );
    const assignment = result.rows[0];

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'lead.assigned', 'lead', $3, $4::jsonb)`,
      [req.tenantId, req.userId, body.leadId, JSON.stringify({ assignedUserId: body.assignedUserId })],
    );

    res.status(201).json({ assignment });
  } catch (err) {
    next(err);
  }
});

/** GET /deals/assignments/:leadId — current (most recent) assignment for a lead */
dealsRouter.get("/assignments/:leadId", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const leadId = paramId(req, "leadId");
    await assertProjectInTenant(req, projectId);
    await assertLeadInProject(req, projectId, leadId);

    const result = await req.tenantDb!.query(
      `SELECT ${ASSIGNMENT_COLUMNS} FROM lead_assignments
       WHERE tenant_id = $1 AND project_id = $2 AND lead_id = $3
       ORDER BY assigned_at DESC
       LIMIT 1`,
      [req.tenantId, projectId, leadId],
    );
    res.json({ assignment: result.rows[0] ?? null });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /deals/check-stalled — manually run the stalled-deal follow-up
 * check (no cron/scheduler infra exists in this codebase; same gap/
 * workaround as POST .../sequences/advance).
 */
dealsRouter.post("/check-stalled", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const created = await checkStalledDeals(req.tenantDb!, req.tenantId!, projectId);
    res.json({ followUpsCreated: created, thresholdDays: STAGE_STALL_THRESHOLD_DAYS });
  } catch (err) {
    next(err);
  }
});

/** GET /deals/:id */
dealsRouter.get("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const dealId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const deal = await loadDealOr404(req, projectId, dealId);
    res.json({ deal });
  } catch (err) {
    next(err);
  }
});

const updateDealSchema = z
  .object({
    stage: z.enum(DEAL_STAGES).optional(),
    valueAmount: z.number().nonnegative().max(999_999_999.99).nullish(),
    expectedCloseDate: z.string().date().nullish(),
    ownerUserId: z.string().uuid().nullish(),
    // Ported from milestone3-phase2 (packages/db/migrations/
    // 442_add_outcome_reasons_to_deals.sql): the spec's "record lost/won
    // outcomes" requirement — moving a deal to 'lost' requires a reason,
    // moving to 'won' accepts an optional one. This does not change which
    // stage transitions are allowed (still unrestricted, per this file's
    // own header comment) — only what's required alongside a transition
    // to these two specific stages.
    lostReason: z.string().trim().min(1).max(2000).optional(),
    wonReason: z.string().trim().min(1).max(2000).optional(),
    // Sales Conversion workspace fields (713_add_sales_conversion_workspace_
    // fields_to_deals.sql) — see createDealSchema's comment above.
    name: z.string().trim().min(1).max(500).nullish(),
    currency: z.string().trim().length(3).toUpperCase().optional(),
    description: z.string().trim().max(10_000).nullish(),
    productService: z.string().trim().max(500).nullish(),
    companyId: z.string().uuid().nullish(),
    contactId: z.string().uuid().nullish(),
    sourceCampaignId: z.string().uuid().nullish(),
  })
  .superRefine((body, ctx) => {
    if (body.stage === "lost" && !body.lostReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "lostReason is required when moving a deal to the 'lost' stage",
        path: ["lostReason"],
      });
    }
  });

/**
 * PATCH /deals/:id — update stage/value/expected close date/owner. A real
 * stage change bumps stage_changed_at to now() (the API layer, not a DB
 * trigger — see 278_create_deals.sql's header comment), which is what
 * drives the stalled-deal follow-up check. Reaching 'won' is what makes a
 * lead appear in the `customers` view.
 *
 * lostReason/wonReason (packages/db/migrations/
 * 442_add_outcome_reasons_to_deals.sql, ported from milestone3-phase2):
 * moving a deal to 'lost' requires lostReason in the body (rejected
 * otherwise); moving to 'won' accepts an optional wonReason. Stage
 * transitions were previously fully unrestricted (any stage -> any other
 * stage) — the one restriction added here (Growth Journey Stage 9, "Sales
 * Conversion" workspace spec section 4: "Won and Lost must be terminal
 * states unless existing business rules explicitly support reopening") is
 * that a deal already in 'won'/'lost' can no longer be moved to a
 * DIFFERENT stage at all — no business rule in this codebase ever allowed
 * reopening one. Every other stage pair remains unrestricted, unchanged
 * from this file's original behavior.
 *
 * Core Hardening Sprint Priority 3: this rule is now a named, independently
 * tested function (lib/salesPipeline.ts's assertValidDealStageTransition)
 * instead of an inline conditional — see its own header comment for why a
 * stricter linear/forward-only state machine was deliberately NOT added
 * here, and why sales_pipeline_setup.active_stage_keys is deliberately not
 * consulted as a transition gate.
 */
dealsRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    const dealId = paramId(req, "id");
    await assertProjectInTenant(req, projectId);
    const existing = await loadDealOr404(req, projectId, dealId);
    const body = updateDealSchema.parse(req.body);

    if (Object.keys(body).length === 0) {
      throw Errors.badRequest("At least one field is required");
    }
    if (body.stage !== undefined) {
      assertValidDealStageTransition(existing.stage as DealStage, body.stage);
    }
    if (body.ownerUserId) await assertActiveTenantMember(req.tenantDb!, req.tenantId!, body.ownerUserId);
    if (body.companyId) await assertCompanyInProject(req, projectId, body.companyId);
    if (body.contactId) await assertContactInProject(req, projectId, body.contactId);
    if (body.sourceCampaignId) await assertCampaignInProject(req, projectId, body.sourceCampaignId);

    const stageChanged = body.stage !== undefined && body.stage !== existing.stage;

    const result = await req.tenantDb!.query(
      `UPDATE deals
       SET stage = COALESCE($3, stage),
           value_amount = CASE WHEN $4::boolean THEN $5 ELSE value_amount END,
           expected_close_date = CASE WHEN $6::boolean THEN $7 ELSE expected_close_date END,
           owner_user_id = CASE WHEN $8::boolean THEN $9 ELSE owner_user_id END,
           lost_reason = CASE WHEN $3 = 'lost' THEN $11 ELSE lost_reason END,
           won_reason = CASE WHEN $3 = 'won' THEN $12 ELSE won_reason END,
           stage_changed_at = CASE WHEN $10::boolean THEN now() ELSE stage_changed_at END,
           name = CASE WHEN $13::boolean THEN $14 ELSE name END,
           currency = COALESCE($15, currency),
           description = CASE WHEN $16::boolean THEN $17 ELSE description END,
           product_service = CASE WHEN $18::boolean THEN $19 ELSE product_service END,
           company_id = CASE WHEN $20::boolean THEN $21 ELSE company_id END,
           contact_id = CASE WHEN $22::boolean THEN $23 ELSE contact_id END,
           source_campaign_id = CASE WHEN $24::boolean THEN $25 ELSE source_campaign_id END
       WHERE id = $1 AND tenant_id = $2
       RETURNING ${DEAL_COLUMNS}`,
      [
        dealId,
        req.tenantId,
        body.stage ?? null,
        "valueAmount" in body,
        body.valueAmount ?? null,
        "expectedCloseDate" in body,
        body.expectedCloseDate ?? null,
        "ownerUserId" in body,
        body.ownerUserId ?? null,
        stageChanged,
        body.lostReason ?? null,
        body.wonReason ?? null,
        "name" in body,
        body.name ?? null,
        body.currency ?? null,
        "description" in body,
        body.description ?? null,
        "productService" in body,
        body.productService ?? null,
        "companyId" in body,
        body.companyId ?? null,
        "contactId" in body,
        body.contactId ?? null,
        "sourceCampaignId" in body,
        body.sourceCampaignId ?? null,
      ],
    );
    const deal = result.rows[0];

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'deal.updated', 'deal', $3, $4::jsonb)`,
      [req.tenantId, req.userId, dealId, JSON.stringify({ ...body, stageChanged })],
    );

    res.json({ deal });
  } catch (err) {
    next(err);
  }
});
