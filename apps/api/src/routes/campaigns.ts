import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { notifyTenantOwnersAndAdmins } from "../lib/notify.js";
import { gatherCampaignIntelligence } from "../lib/campaignIntelligence.js";
import {
  generateCampaignProposals,
  mapToExistingChannel,
  CAMPAIGN_TYPES,
  MIN_CAMPAIGN_QUANTITY,
  MAX_CAMPAIGN_QUANTITY,
} from "../lib/campaignGenerator.js";
import { syncCampaignExecutionStatusForProject } from "../lib/campaignExecutionStatus.js";
import { SEGMENT_KEYS } from "../lib/audienceSegments.js";
import {
  computeCampaignPerformanceSummary,
  computeCampaignPerformanceTimeseries,
  computeCampaignPerformanceByCampaign,
} from "../lib/campaignPerformance.js";

/**
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/campaigns
 *
 * Campaigns go through a real draft -> pending_approval -> approved |
 * rejected flow, using the existing `approvals` table/pattern (see
 * src/routes/approvals.ts and packages/db/migrations
 * 023_add_campaign_id_to_approvals.sql) rather than a parallel approval
 * mechanism. There is no outbound email/social send integration in this
 * phase: "approved" only means a human signed off — nothing is actually
 * sent/published, and the API never claims otherwise.
 */
export const campaignsRouter = Router({ mergeParams: true });
campaignsRouter.use(requireAuth, requireTenantMembership);

const CHANNELS = ["email", "social", "content", "event", "other"] as const;

const createCampaignSchema = z.object({
  name: z.string().trim().min(1).max(200),
  channel: z.enum(CHANNELS).optional(),
  objective: z.string().trim().max(2000).optional(),
  audienceDescription: z.string().trim().max(2000).optional(),
  scheduledAt: z.string().datetime().optional(),
  endAt: z.string().datetime().optional(),
  campaignType: z.enum(CAMPAIGN_TYPES).optional(),
  targetIcpProfileId: z.string().uuid().optional(),
  targetAudienceSegment: z.enum(SEGMENT_KEYS as [string, ...string[]]).optional(),
  budget: z.number().min(0).max(100_000_000).optional(),
  /** Creation wizard's Landing page step, Option C ("use an external website") — never required, independent of any real landing_pages link. */
  externalLandingUrl: z.string().trim().url().max(2000).optional(),
});

const updateCampaignSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  channel: z.enum(CHANNELS).optional(),
  objective: z.string().trim().max(2000).optional(),
  audienceDescription: z.string().trim().max(2000).optional(),
  scheduledAt: z.string().datetime().nullable().optional(),
  endAt: z.string().datetime().nullable().optional(),
  campaignType: z.enum(CAMPAIGN_TYPES).nullable().optional(),
  targetIcpProfileId: z.string().uuid().nullable().optional(),
  targetAudienceSegment: z.enum(SEGMENT_KEYS as [string, ...string[]]).nullable().optional(),
  budget: z.number().min(0).max(100_000_000).nullable().optional(),
  externalLandingUrl: z.string().trim().url().max(2000).nullable().optional(),
});

const addMemberSchema = z.object({
  leadId: z.string().uuid(),
});

const generateCampaignsSchema = z.object({
  /** 1-3 — the only quantities the dashboard's quantity selector ever offers. Defaults to 1 (the recommended, cheapest option) so an old/stray client that posts no body still gets the honest minimum rather than a surprise batch. */
  quantity: z.coerce.number().int().min(MIN_CAMPAIGN_QUANTITY).max(MAX_CAMPAIGN_QUANTITY).default(MIN_CAMPAIGN_QUANTITY),
  /**
   * Optional client-generated key (same convention as agentRuns.ts's
   * createRunSchema.idempotencyKey) so a network retry or an accidental
   * double-click never creates a second batch of draft campaigns — a repeat
   * POST with the same key returns the campaigns already created by the
   * first successful call instead of generating (and spending LLM tokens)
   * again.
   */
  idempotencyKey: z.string().trim().max(200).optional(),
});

const CAMPAIGN_COLUMNS = `id, tenant_id, project_id, name, channel, objective, audience_description, status,
       scheduled_at, end_at, created_by, created_at, updated_at, generation_source, campaign_type,
       target_icp_profile_id, target_audience_segment, budget, spend, strategy, generation_meta, external_landing_url`;

async function loadProjectOr404(tenantDb: import("pg").PoolClient, tenantId: string, projectId: string) {
  const project = await tenantDb.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    tenantId,
  ]);
  if (project.rowCount === 0) throw Errors.notFound("Project not found");
}

async function assertIcpProfileInProjectIfSet(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  projectId: string,
  targetIcpProfileId: string | null | undefined,
) {
  if (!targetIcpProfileId) return;
  const result = await tenantDb.query(
    "SELECT 1 FROM icp_profiles WHERE id = $1 AND tenant_id = $2 AND project_id = $3",
    [targetIcpProfileId, tenantId, projectId],
  );
  if (result.rowCount === 0) throw Errors.badRequest("targetIcpProfileId does not refer to an ICP profile in this project.");
}

async function loadCampaignOr404(
  tenantDb: import("pg").PoolClient,
  tenantId: string,
  projectId: string,
  campaignId: string,
) {
  const result = await tenantDb.query(
    `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = $1 AND tenant_id = $2 AND project_id = $3`,
    [campaignId, tenantId, projectId],
  );
  if (result.rowCount === 0) throw Errors.notFound("Campaign not found");
  return result.rows[0];
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/campaigns */
campaignsRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const result = await req.tenantDb!.query(
      `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns
       WHERE tenant_id = $1 AND project_id = $2
       ORDER BY created_at DESC
       LIMIT 200`,
      [req.tenantId, projectId],
    );
    res.json({ campaigns: result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns */
campaignsRouter.post("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const body = createCampaignSchema.parse(req.body);
    await assertIcpProfileInProjectIfSet(req.tenantDb!, req.tenantId!, projectId, body.targetIcpProfileId);

    const result = await req.tenantDb!.query(
      `INSERT INTO campaigns (tenant_id, project_id, name, channel, objective, audience_description, scheduled_at,
                              end_at, campaign_type, target_icp_profile_id, target_audience_segment, budget, created_by, external_landing_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING ${CAMPAIGN_COLUMNS}`,
      [
        req.tenantId,
        projectId,
        body.name,
        body.channel ?? "email",
        body.objective ?? null,
        body.audienceDescription ?? null,
        body.scheduledAt ?? null,
        body.endAt ?? null,
        body.campaignType ?? null,
        body.targetIcpProfileId ?? null,
        body.targetAudienceSegment ?? null,
        body.budget ?? null,
        req.userId,
        body.externalLandingUrl ?? null,
      ],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.created', 'campaign', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, result.rows[0].id],
    );

    res.status(201).json({ campaign: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/campaigns/intelligence-readiness
 *
 * Phase 2: an honest readiness summary of which real data sources exist for
 * this project before offering AI generation — never fabricates a "ready"
 * flag for a source that doesn't exist. Returns the full gathered
 * CampaignIntelligence so the dashboard can show a preview (counts, not raw
 * rows for every table) alongside the readiness flags.
 *
 * Registered BEFORE the GET /:campaignId route below: Express matches
 * routes in registration order, and /:campaignId would otherwise swallow
 * "/intelligence-readiness" as a (non-UUID, 400-rejected) campaignId.
 */
campaignsRouter.get("/intelligence-readiness", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    const intelligence = await gatherCampaignIntelligence(req.tenantDb!, req.tenantId!, projectId);
    res.json({ intelligence });
  } catch (err) {
    next(err);
  }
});

const performanceQuerySchema = z.object({
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

/**
 * GET /api/v1/tenants/:tenantId/projects/:projectId/campaigns/performance
 *
 * Project-wide (all campaigns) KPI summary + a date-bucketed time series
 * for the Campaigns overview page's chart — see campaignPerformance.ts for
 * the exact, honest definitions (visitors from real landing_page_events,
 * leads/qualified leads from real leads rows, revenue from the real
 * `customers` won-deal view). Registered BEFORE /:campaignId for the same
 * route-ordering reason as /intelligence-readiness above.
 */
campaignsRouter.get("/performance", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);
    const query = performanceQuerySchema.parse(req.query);

    const [summary, timeseries, byCampaign] = await Promise.all([
      computeCampaignPerformanceSummary(req.tenantDb!, req.tenantId!, projectId),
      computeCampaignPerformanceTimeseries(req.tenantDb!, req.tenantId!, projectId, {
        from: query.from,
        to: query.to,
      }),
      computeCampaignPerformanceByCampaign(req.tenantDb!, req.tenantId!, projectId),
    ]);

    res.json({ summary, timeseries, byCampaign });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId */
campaignsRouter.get("/:campaignId", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const campaign = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);

    const members = await req.tenantDb!.query(
      `SELECT cm.id, cm.status, cm.created_at, l.id AS lead_id, l.name, l.email, l.company, l.source
       FROM campaign_members cm
       JOIN leads l ON l.id = cm.lead_id
       WHERE cm.tenant_id = $1 AND cm.campaign_id = $2
       ORDER BY cm.created_at DESC`,
      [req.tenantId, campaignId],
    );

    const approvals = await req.tenantDb!.query(
      `SELECT id, status, requested_by, reviewed_by, reason, decision_notes, requested_at, reviewed_at
       FROM approvals
       WHERE tenant_id = $1 AND campaign_id = $2
       ORDER BY requested_at DESC`,
      [req.tenantId, campaignId],
    );

    res.json({ campaign, members: members.rows, approvals: approvals.rows });
  } catch (err) {
    next(err);
  }
});

/** PATCH /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId — only while 'draft' */
campaignsRouter.patch("/:campaignId", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const body = updateCampaignSchema.parse(req.body);
    if (Object.keys(body).length === 0) {
      throw Errors.badRequest("At least one field is required");
    }

    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (existing.status !== "draft") {
      throw Errors.conflict("Only a draft campaign can be edited");
    }
    if (body.targetIcpProfileId !== undefined) {
      await assertIcpProfileInProjectIfSet(req.tenantDb!, req.tenantId!, projectId, body.targetIcpProfileId);
    }

    const result = await req.tenantDb!.query(
      `UPDATE campaigns
       SET name = COALESCE($3, name),
           channel = COALESCE($4, channel),
           objective = COALESCE($5, objective),
           audience_description = COALESCE($6, audience_description),
           scheduled_at = CASE WHEN $7 THEN $8::timestamptz ELSE scheduled_at END,
           end_at = CASE WHEN $9 THEN $10::timestamptz ELSE end_at END,
           campaign_type = CASE WHEN $11 THEN $12 ELSE campaign_type END,
           target_icp_profile_id = CASE WHEN $13 THEN $14::uuid ELSE target_icp_profile_id END,
           budget = CASE WHEN $15 THEN $16 ELSE budget END,
           target_audience_segment = CASE WHEN $17 THEN $18 ELSE target_audience_segment END,
           external_landing_url = CASE WHEN $19 THEN $20 ELSE external_landing_url END
       WHERE id = $1 AND tenant_id = $2 AND status = 'draft'
       RETURNING ${CAMPAIGN_COLUMNS}`,
      [
        campaignId,
        req.tenantId,
        body.name ?? null,
        body.channel ?? null,
        body.objective ?? null,
        body.audienceDescription ?? null,
        body.scheduledAt !== undefined,
        body.scheduledAt ?? null,
        body.endAt !== undefined,
        body.endAt ?? null,
        body.campaignType !== undefined,
        body.campaignType ?? null,
        body.targetIcpProfileId !== undefined,
        body.targetIcpProfileId ?? null,
        body.budget !== undefined,
        body.budget ?? null,
        body.targetAudienceSegment !== undefined,
        body.targetAudienceSegment ?? null,
        body.externalLandingUrl !== undefined,
        body.externalLandingUrl ?? null,
      ],
    );
    if (result.rowCount === 0) throw Errors.conflict("Only a draft campaign can be edited");

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.updated', 'campaign', $3, $4::jsonb)`,
      [req.tenantId, req.userId, campaignId, JSON.stringify(body)],
    );

    res.json({ campaign: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/submit-for-approval
 *
 * draft -> pending_approval, and creates the real approvals row that the
 * existing approvals queue (GET /api/v1/tenants/:tenantId/approvals) and
 * decision route (POST .../approvals/:approvalId/decision) both already
 * handle generically.
 */
campaignsRouter.post("/:campaignId/submit-for-approval", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);

    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (existing.status !== "draft") {
      throw Errors.conflict("Only a draft campaign can be submitted for approval");
    }

    const updated = await req.tenantDb!.query(
      `UPDATE campaigns SET status = 'pending_approval'
       WHERE id = $1 AND tenant_id = $2 AND status = 'draft'
       RETURNING ${CAMPAIGN_COLUMNS}`,
      [campaignId, req.tenantId],
    );
    if (updated.rowCount === 0) throw Errors.conflict("Only a draft campaign can be submitted for approval");

    const approval = await req.tenantDb!.query(
      `INSERT INTO approvals (tenant_id, campaign_id, requested_by, reason)
       VALUES ($1, $2, $3, $4)
       RETURNING id, campaign_id, status, requested_by, requested_at`,
      [req.tenantId, campaignId, req.userId, `Campaign "${existing.name}" submitted for approval`],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.submitted_for_approval', 'campaign', $3, $4::jsonb)`,
      [req.tenantId, req.userId, campaignId, JSON.stringify({ approvalId: approval.rows[0].id })],
    );

    // Real in-app notification: whoever can approve (owners/admins) needs
    // to know a campaign is now waiting on them — never email/WhatsApp
    // (see src/lib/notify.ts).
    await notifyTenantOwnersAndAdmins({
      client: req.tenantDb!,
      tenantId: req.tenantId!,
      excludeUserId: req.userId,
      type: "campaign.submitted_for_approval",
      title: "Campaign awaiting your approval",
      body: `Campaign "${existing.name}" was submitted for approval.`,
      linkUrl: `/tenants/${req.tenantId}/projects/${projectId}/campaigns/${campaignId}`,
    });

    res.status(201).json({ campaign: updated.rows[0], approval: approval.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/generate
 *
 * Phase 3: gathers real business intelligence, asks the configured LLM
 * provider for EXACTLY `quantity` (1-3, default 1) structured campaign
 * proposals in one call, and inserts each as a real `campaigns` row
 * (status='draft', generation_source='ai') — the exact same draft lifecycle
 * a manually-created campaign uses, so review/edit/submit-for-approval/
 * reject all work unchanged. Never fabricates proposals when the LLM isn't
 * configured, budget is exceeded, or generation fails — returns an honest
 * status instead. Also never claims the full requested quantity was
 * generated if the provider honestly returned fewer.
 *
 * Idempotency: an optional `idempotencyKey` (same convention as
 * agentRuns.ts) is stamped into every created row's generation_meta. A
 * repeat POST with the same key (a retried request after a timeout, or a
 * double-click that got through before the Generate button's disabled
 * state took effect) returns the campaigns the first call already created
 * instead of spending LLM tokens and inserting a duplicate batch.
 */
campaignsRouter.post("/generate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const body = generateCampaignsSchema.parse(req.body ?? {});
    await loadProjectOr404(req.tenantDb!, req.tenantId!, projectId);

    if (body.idempotencyKey) {
      const existing = await req.tenantDb!.query(
        `SELECT ${CAMPAIGN_COLUMNS} FROM campaigns
         WHERE tenant_id = $1 AND project_id = $2 AND generation_meta->>'idempotencyKey' = $3
         ORDER BY created_at ASC`,
        [req.tenantId, projectId, body.idempotencyKey],
      );
      if (existing.rowCount && existing.rowCount > 0) {
        res.json({
          status: "ok",
          message: null,
          providerName: (existing.rows[0] as { generation_meta?: { providerName?: string } }).generation_meta?.providerName ?? null,
          modelUsed: (existing.rows[0] as { generation_meta?: { modelUsed?: string } }).generation_meta?.modelUsed ?? null,
          requestedQuantity: body.quantity,
          actualQuantity: existing.rowCount,
          usage: null,
          campaigns: existing.rows,
        });
        return;
      }
    }

    const intelligence = await gatherCampaignIntelligence(req.tenantDb!, req.tenantId!, projectId);
    const generation = await generateCampaignProposals(req.tenantDb!, req.tenantId!, projectId, intelligence, body.quantity);

    if (generation.status !== "ok" || !generation.proposals) {
      res.json({
        status: generation.status,
        message: generation.message,
        providerName: generation.providerName,
        modelUsed: generation.modelUsed,
        requestedQuantity: generation.requestedQuantity,
        actualQuantity: generation.actualQuantity,
        usage: generation.usage,
        campaigns: [],
      });
      return;
    }

    const generatedAt = new Date().toISOString();
    const createdCampaigns: unknown[] = [];
    for (const proposal of generation.proposals) {
      // A proposal's targetIcp is free text from the model, matched back to
      // a real icp_profiles row by name only when it's an exact match —
      // never a fabricated FK; null is fine (the full targetIcp text is
      // still preserved in `strategy`).
      let targetIcpProfileId: string | null = null;
      if (proposal.targetIcp) {
        const icpMatch = await req.tenantDb!.query(
          `SELECT id FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
          [req.tenantId, projectId, proposal.targetIcp],
        );
        targetIcpProfileId = icpMatch.rows[0]?.id ?? null;
      }

      const inserted = await req.tenantDb!.query(
        `INSERT INTO campaigns (
           tenant_id, project_id, name, channel, objective, audience_description, campaign_type,
           target_icp_profile_id, created_by, generation_source, strategy, generation_meta
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ai', $10::jsonb, $11::jsonb)
         RETURNING ${CAMPAIGN_COLUMNS}`,
        [
          req.tenantId,
          projectId,
          proposal.campaignName,
          mapToExistingChannel(proposal.recommendedChannels),
          proposal.primaryObjective,
          proposal.targetAudience,
          proposal.campaignType,
          targetIcpProfileId,
          req.userId,
          JSON.stringify(proposal),
          JSON.stringify({
            providerName: generation.providerName,
            modelUsed: generation.modelUsed,
            generatedAt,
            requestedQuantity: generation.requestedQuantity,
            ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
          }),
        ],
      );
      createdCampaigns.push(inserted.rows[0]);

      await req.tenantDb!.query(
        `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
         VALUES ($1, 'user', $2, 'campaign.ai_generated', 'campaign', $3, $4::jsonb)`,
        [req.tenantId, req.userId, (inserted.rows[0] as { id: string }).id, JSON.stringify({ providerName: generation.providerName, modelUsed: generation.modelUsed })],
      );
    }

    res.status(201).json({
      status: "ok",
      message: generation.message,
      providerName: generation.providerName,
      modelUsed: generation.modelUsed,
      requestedQuantity: generation.requestedQuantity,
      actualQuantity: generation.actualQuantity,
      usage: generation.usage,
      campaigns: createdCampaigns,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/regenerate
 *
 * Re-runs generation and REPLACES this single AI-origin draft's strategy in
 * place (not a new row) — only while still 'draft' and 'ai'-originated, so
 * a manually-created or already-submitted campaign can never be silently
 * rewritten.
 */
campaignsRouter.post("/:campaignId/regenerate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (existing.status !== "draft" || existing.generation_source !== "ai") {
      throw Errors.conflict("Only a draft, AI-generated campaign can be regenerated");
    }

    const intelligence = await gatherCampaignIntelligence(req.tenantDb!, req.tenantId!, projectId);
    const generation = await generateCampaignProposals(req.tenantDb!, req.tenantId!, projectId, intelligence);

    if (generation.status !== "ok" || !generation.proposals) {
      res.json({ status: generation.status, message: generation.message, providerName: generation.providerName, campaign: existing });
      return;
    }

    const proposal = generation.proposals[0];
    let targetIcpProfileId: string | null = null;
    if (proposal.targetIcp) {
      const icpMatch = await req.tenantDb!.query(
        `SELECT id FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
        [req.tenantId, projectId, proposal.targetIcp],
      );
      targetIcpProfileId = icpMatch.rows[0]?.id ?? null;
    }

    const updated = await req.tenantDb!.query(
      `UPDATE campaigns
       SET name = $3, channel = $4, objective = $5, audience_description = $6, campaign_type = $7,
           target_icp_profile_id = $8, strategy = $9::jsonb, generation_meta = $10::jsonb
       WHERE id = $1 AND tenant_id = $2 AND status = 'draft' AND generation_source = 'ai'
       RETURNING ${CAMPAIGN_COLUMNS}`,
      [
        campaignId,
        req.tenantId,
        proposal.campaignName,
        mapToExistingChannel(proposal.recommendedChannels),
        proposal.primaryObjective,
        proposal.targetAudience,
        proposal.campaignType,
        targetIcpProfileId,
        JSON.stringify(proposal),
        JSON.stringify({ providerName: generation.providerName, generatedAt: new Date().toISOString(), regenerated: true }),
      ],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.ai_regenerated', 'campaign', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, campaignId],
    );

    res.json({ status: "ok", providerName: generation.providerName, campaign: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/reject
 *
 * Rejects a draft campaign proposal outright (before it was ever submitted
 * for approval) — reuses the existing 'rejected' status value, no new
 * status needed. A campaign already submitted is rejected via the existing
 * approvals decision route instead.
 */
campaignsRouter.post("/:campaignId/reject", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (existing.status !== "draft") {
      throw Errors.conflict("Only a draft campaign can be rejected this way");
    }

    const updated = await req.tenantDb!.query(
      `UPDATE campaigns SET status = 'rejected' WHERE id = $1 AND tenant_id = $2 AND status = 'draft'
       RETURNING ${CAMPAIGN_COLUMNS}`,
      [campaignId, req.tenantId],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.rejected', 'campaign', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, campaignId],
    );

    res.json({ campaign: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/sync-execution-status
 *
 * Re-derives this ONE campaign's execution status (queued/running/published/
 * sent/failed/completed) from its real linked evidence (postiz_social_posts /
 * sequence_enrollments via the campaign_attribution view) — the same logic
 * the postiz publish/sync routes and the sequence-send cron already trigger
 * automatically; exposed here so the dashboard can request a fresh read
 * on demand (e.g. right after a user manually syncs a Postiz post).
 */
campaignsRouter.post("/:campaignId/sync-execution-status", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);

    await syncCampaignExecutionStatusForProject(req.tenantDb!, req.tenantId!, projectId);
    const refreshed = await req.tenantDb!.query(`SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = $1 AND tenant_id = $2`, [
      campaignId,
      req.tenantId,
    ]);
    res.json({ campaign: refreshed.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/pause
 * POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/resume
 *
 * 'paused' is an explicit human action, never something campaignExecutionStatus.ts
 * infers from evidence — pausing only flips this campaign's own `campaigns.status`
 * (a human must separately pause/stop whatever's actually running: Postiz
 * posts already queued there are not retroactively cancelled, and an
 * already-active sequence_enrollment is not forcibly stopped — this matches
 * the pre-existing, documented scope limit on sequences' own pause action).
 * Resuming re-enters the same execution-state machine sync-execution-status
 * uses, so a resumed campaign picks up its real current state immediately
 * rather than sitting stale until the next automatic sync.
 */
campaignsRouter.post("/:campaignId/pause", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (!["approved", "queued", "running"].includes(existing.status)) {
      throw Errors.conflict(`Only an approved/queued/running campaign can be paused (current status: ${existing.status})`);
    }

    const updated = await req.tenantDb!.query(
      `UPDATE campaigns SET status = 'paused', updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING ${CAMPAIGN_COLUMNS}`,
      [campaignId, req.tenantId],
    );
    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.paused', 'campaign', $3, $4::jsonb)`,
      [req.tenantId, req.userId, campaignId, JSON.stringify({ from: existing.status })],
    );
    res.json({ campaign: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});

campaignsRouter.post("/:campaignId/resume", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const existing = await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);
    if (existing.status !== "paused") {
      throw Errors.conflict(`Only a paused campaign can be resumed (current status: ${existing.status})`);
    }

    const updated = await req.tenantDb!.query(
      `UPDATE campaigns SET status = 'approved', updated_at = now() WHERE id = $1 AND tenant_id = $2 RETURNING ${CAMPAIGN_COLUMNS}`,
      [campaignId, req.tenantId],
    );
    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.resumed', 'campaign', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, campaignId],
    );
    await syncCampaignExecutionStatusForProject(req.tenantDb!, req.tenantId!, projectId);
    const refreshed = await req.tenantDb!.query(`SELECT ${CAMPAIGN_COLUMNS} FROM campaigns WHERE id = $1 AND tenant_id = $2`, [
      campaignId,
      req.tenantId,
    ]);
    res.json({ campaign: refreshed.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** GET /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/members */
campaignsRouter.get("/:campaignId/members", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);

    const members = await req.tenantDb!.query(
      `SELECT cm.id, cm.status, cm.created_at, l.id AS lead_id, l.name, l.email, l.company, l.source
       FROM campaign_members cm
       JOIN leads l ON l.id = cm.lead_id
       WHERE cm.tenant_id = $1 AND cm.campaign_id = $2
       ORDER BY cm.created_at DESC`,
      [req.tenantId, campaignId],
    );
    res.json({ members: members.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/campaigns/:campaignId/members */
campaignsRouter.post("/:campaignId/members", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const campaignId = z.string().uuid().parse(req.params.campaignId);
    const body = addMemberSchema.parse(req.body);

    await loadCampaignOr404(req.tenantDb!, req.tenantId!, projectId, campaignId);

    const lead = await req.tenantDb!.query("SELECT 1 FROM leads WHERE id = $1 AND tenant_id = $2 AND project_id = $3", [
      body.leadId,
      req.tenantId,
      projectId,
    ]);
    if (lead.rowCount === 0) throw Errors.notFound("Lead not found in this project");

    const existing = await req.tenantDb!.query(
      "SELECT 1 FROM campaign_members WHERE tenant_id = $1 AND campaign_id = $2 AND lead_id = $3",
      [req.tenantId, campaignId, body.leadId],
    );
    if ((existing.rowCount ?? 0) > 0) {
      throw Errors.conflict("This lead is already attached to the campaign");
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO campaign_members (tenant_id, campaign_id, lead_id, added_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id, campaign_id, lead_id, status, created_at`,
      [req.tenantId, campaignId, body.leadId, req.userId],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'campaign.member_added', 'campaign', $3, $4::jsonb)`,
      [req.tenantId, req.userId, campaignId, JSON.stringify({ leadId: body.leadId })],
    );

    res.status(201).json({ member: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
