import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { generateIcpCandidates, MIN_ICP_QUANTITY, MAX_ICP_QUANTITY, type IcpCandidate } from "../lib/icpGenerator.js";
import { extractFirmographicProfile, findOverlappingIcps, type IcpOverlapProfile } from "../lib/icpOverlapDetection.js";
import { analyzeIcpOpportunities } from "../lib/icpGapAnalysis.js";

export const icpProfilesRouter = Router({ mergeParams: true });
icpProfilesRouter.use(requireAuth, requireTenantMembership);

const createIcpSchema = z.object({
  name: z.string().trim().min(1).max(200),
  segment: z.string().trim().max(200).optional(),
  description: z.string().trim().max(5000).optional(),
  painPoints: z.array(z.string().trim().max(500)).max(50).optional(),
  channels: z.array(z.string().trim().max(100)).max(50).optional(),
  firmographics: z.record(z.string(), z.unknown()).optional(),
  isPrimary: z.boolean().optional(),
  decisionMakerTitles: z.array(z.string().trim().max(200)).max(50).optional(),
  buyingSignals: z.array(z.string().trim().max(500)).max(50).optional(),
  exclusions: z.array(z.string().trim().max(500)).max(50).optional(),
});

/** Same editable-criteria fields as create, all optional — a PATCH only
 * touches fields the caller actually sent. */
const updateIcpSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  segment: z.string().trim().max(200).optional(),
  description: z.string().trim().max(5000).optional(),
  painPoints: z.array(z.string().trim().max(500)).max(50).optional(),
  channels: z.array(z.string().trim().max(100)).max(50).optional(),
  firmographics: z.record(z.string(), z.unknown()).optional(),
  decisionMakerTitles: z.array(z.string().trim().max(200)).max(50).optional(),
  buyingSignals: z.array(z.string().trim().max(500)).max(50).optional(),
  exclusions: z.array(z.string().trim().max(500)).max(50).optional(),
});

async function assertProjectInTenant(req: import("express").Request, projectId: string) {
  const r = await req.tenantDb!.query("SELECT 1 FROM projects WHERE id = $1 AND tenant_id = $2", [
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("Project not found");
}

/** GET /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles */
icpProfilesRouter.get("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);

    const result = await req.tenantDb!.query(
      `SELECT * FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [projectId, req.tenantId],
    );
    res.json({ icpProfiles: result.rows });
  } catch (err) {
    next(err);
  }
});

/** POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles */
icpProfilesRouter.post("/", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);
    const body = createIcpSchema.parse(req.body);

    // Core Hardening Sprint Priority 2: keep exactly one is_primary=true row
    // per project. Previously this INSERT accepted body.isPrimary straight
    // through with no corresponding UPDATE to unset any existing primary —
    // creating a second ICP with isPrimary:true left two rows simultaneously
    // "primary", which every ORDER BY is_primary DESC, ... consumer across
    // the codebase (explainableScoring.ts, discoveryRun.ts, discoveryAutomation.ts,
    // etc.) implicitly assumes can't happen.
    if (body.isPrimary) {
      await req.tenantDb!.query(
        `UPDATE icp_profiles SET is_primary = false WHERE project_id = $1 AND tenant_id = $2 AND is_primary = true`,
        [projectId, req.tenantId],
      );
    }

    const result = await req.tenantDb!.query(
      `INSERT INTO icp_profiles
         (tenant_id, project_id, name, segment, description, pain_points, channels, firmographics, is_primary,
          decision_maker_titles, buying_signals, exclusions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12)
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.name,
        body.segment ?? null,
        body.description ?? null,
        body.painPoints ?? [],
        body.channels ?? [],
        JSON.stringify(body.firmographics ?? {}),
        body.isPrimary ?? false,
        body.decisionMakerTitles ?? [],
        body.buyingSignals ?? [],
        body.exclusions ?? [],
      ],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'icp_profile.created', 'icp_profile', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, result.rows[0].id],
    );

    res.status(201).json({ icpProfile: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/** Same editable fields as createIcpSchema, but every field optional — a
 * check-overlap call may be run against a half-filled-in draft the user is
 * still typing, not just a complete candidate. */
const checkOverlapSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().max(200).optional(),
  segment: z.string().trim().max(200).optional(),
  description: z.string().trim().max(5000).optional(),
  painPoints: z.array(z.string().trim().max(500)).max(50).optional(),
  firmographics: z.record(z.string(), z.unknown()).optional(),
  decisionMakerTitles: z.array(z.string().trim().max(200)).max(50).optional(),
  buyingSignals: z.array(z.string().trim().max(500)).max(50).optional(),
});

async function loadOverlapProfiles(req: import("express").Request, projectId: string): Promise<IcpOverlapProfile[]> {
  const result = await req.tenantDb!.query(
    `SELECT id, name, segment, description, firmographics, decision_maker_titles, pain_points, buying_signals
     FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status != 'archived'`,
    [projectId, req.tenantId],
  );
  return result.rows.map(extractFirmographicProfile);
}

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/check-overlap
 *
 * Dry-run only — never creates/edits/archives anything. Compares a
 * candidate ICP (a fully-typed new profile, or an existing profile's `id`
 * being edited) against every OTHER non-archived profile in this project
 * using icpOverlapDetection.ts's deterministic, explainable scoring, and
 * returns the ranked results for the caller to warn the user with before
 * they actually submit POST / or PATCH /:id. Satisfies the spec's "before
 * generating a new ICP: compare it with every existing ICP... warn users
 * about overlapping profiles" requirement without silently blocking
 * creation — the human still decides.
 */
icpProfilesRouter.post("/check-overlap", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);
    const body = checkOverlapSchema.parse(req.body ?? {});

    const candidate: IcpOverlapProfile = extractFirmographicProfile({
      id: body.id ?? null,
      name: body.name ?? "",
      segment: body.segment ?? null,
      description: body.description ?? null,
      firmographics: body.firmographics ?? {},
      decision_maker_titles: body.decisionMakerTitles ?? [],
      pain_points: body.painPoints ?? [],
      buying_signals: body.buyingSignals ?? [],
    });

    const existing = await loadOverlapProfiles(req, projectId);
    const overlaps = findOverlappingIcps(candidate, existing);

    res.json({
      overlaps,
      highestClassification: overlaps[0]?.classification ?? "distinct",
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/analyze-opportunities
 *
 * "Analyse ICP opportunities" (ICP Strategy & Management redesign). Read-
 * only — never creates/edits/archives/approves anything; returns
 * prioritized recommendations (improve_existing / create_new /
 * merge_or_archive) for a human to act on via the existing
 * create/edit/approve/archive endpoints. See icpGapAnalysis.ts for the real
 * deterministic-facts-always-computed, AI-narration-when-available
 * implementation.
 */
icpProfilesRouter.post("/analyze-opportunities", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);

    const result = await analyzeIcpOpportunities(req.tenantDb!, req.tenantId!, projectId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * AI-Powered ICP Generator (Stage 4 sprint). Grounds generation in the
 * project's real saved business profile (icpGenerator.ts never crawls
 * anything itself) and persists each resulting candidate as its own
 * icp_profiles row — always 'draft' (the column default), never
 * auto-approved, exactly like every other icp_profiles creation path. This
 * is purely additive: manual creation (POST /) and growthAnalyzer.ts's
 * accept-icp flow are completely unchanged.
 */
const generateIcpBodySchema = z.object({
  quantity: z.number().int().min(MIN_ICP_QUANTITY).max(MAX_ICP_QUANTITY).optional(),
});

/** Appends " (2)", " (3)", ... until the name doesn't collide with
 * `takenNames` — collisions can come from existing DB rows OR from an
 * earlier candidate in the same generation batch, since the model has no
 * way to know what it itself already named two JSON objects ago. */
function disambiguateName(name: string, takenNames: Set<string>): string {
  if (!takenNames.has(name)) return name;
  let n = 2;
  while (takenNames.has(`${name} (${n})`)) n += 1;
  return `${name} (${n})`;
}

async function insertIcpCandidateRow(
  req: import("express").Request,
  projectId: string,
  candidate: IcpCandidate,
  finalName: string,
  generationContext: Record<string, unknown>,
) {
  const firmographics = {
    industry: candidate.industry,
    geography: candidate.geography,
    companySize: candidate.companySize,
    businessModel: candidate.businessModel,
    productsServices: candidate.productsServices,
  };
  const result = await req.tenantDb!.query(
    `INSERT INTO icp_profiles
       (tenant_id, project_id, name, segment, description, pain_points, firmographics,
        decision_maker_titles, buying_signals, exclusions, generation_method, generation_context, generation_rationale)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, 'ai_generated', $11::jsonb, $12)
     RETURNING *`,
    [
      req.tenantId,
      projectId,
      finalName,
      candidate.segment,
      candidate.description,
      candidate.painPoints,
      JSON.stringify(firmographics),
      candidate.decisionMakerTitles,
      candidate.buyingSignals,
      candidate.exclusions,
      JSON.stringify(generationContext),
      candidate.rationale,
    ],
  );
  await req.tenantDb!.query(
    `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
     VALUES ($1, 'user', $2, 'icp_profile.ai_generated', 'icp_profile', $3, '{}'::jsonb)`,
    [req.tenantId, req.userId, result.rows[0].id],
  );
  return result.rows[0];
}

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/generate
 *
 * Generates `quantity` (1-5, default 3) candidate ICP profiles via
 * icpGenerator.ts and persists each as a new 'draft' icp_profiles row.
 * Returns an honest non-200-but-ok-shaped body on not_configured/
 * budget_exceeded/error (same convention as onboarding.ts's
 * ai-recommendations) — never an HTTP error for an honest "AI isn't
 * available right now" outcome, since that's an expected, user-facing state
 * the UI must render, not a bug.
 */
icpProfilesRouter.post("/generate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    await assertProjectInTenant(req, projectId);
    const body = generateIcpBodySchema.parse(req.body ?? {});

    const generation = await generateIcpCandidates(req.tenantDb!, req.tenantId!, projectId, body.quantity);

    if (generation.status !== "ok" || !generation.candidates) {
      return res.json({
        status: generation.status,
        message: generation.message,
        icpProfiles: [],
        providerName: generation.providerName,
      });
    }

    const takenNamesResult = await req.tenantDb!.query(`SELECT name FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2`, [
      projectId,
      req.tenantId,
    ]);
    const takenNames = new Set((takenNamesResult.rows as { name: string }[]).map((r) => r.name));

    const generationContext = {
      provider: generation.providerName,
      model: generation.modelUsed,
      generatedAt: new Date().toISOString(),
      contextSummary: generation.contextSummary,
    };

    // Spec: "Before generating a new ICP: compare it with every existing
    // ICP... warn users about overlapping profiles" — icpGenerator.ts's
    // prompt already asks the model to avoid NAME collisions, but that's an
    // instruction to the LLM, not a real check. This is the real,
    // deterministic one (icpOverlapDetection.ts), run against every
    // pre-existing profile AND every earlier candidate already created in
    // THIS SAME batch (so 3 requested profiles that turn out to be 3
    // variations of one segment are flagged against each other too, not
    // just against what existed before this call).
    const knownProfiles = await loadOverlapProfiles(req, projectId);

    const createdRows = [];
    const overlapWarnings: Record<string, ReturnType<typeof findOverlappingIcps>> = {};
    for (const candidate of generation.candidates) {
      const finalName = disambiguateName(candidate.name, takenNames);
      takenNames.add(finalName);
      const created = await insertIcpCandidateRow(req, projectId, candidate, finalName, generationContext);
      createdRows.push(created);

      const candidateProfile = extractFirmographicProfile(created);
      const overlaps = findOverlappingIcps(candidateProfile, knownProfiles).filter((o) => o.classification !== "distinct");
      if (overlaps.length > 0) overlapWarnings[created.id] = overlaps;
      knownProfiles.push(candidateProfile);
    }

    res.status(201).json({
      status: "ok",
      message: generation.message,
      icpProfiles: createdRows,
      overlapWarnings,
      providerName: generation.providerName,
      requestedQuantity: generation.requestedQuantity,
      actualQuantity: generation.actualQuantity,
    });
  } catch (err) {
    next(err);
  }
});

async function loadIcpProfileOr404(req: import("express").Request, projectId: string, icpProfileId: string) {
  const r = await req.tenantDb!.query(`SELECT * FROM icp_profiles WHERE id = $1 AND project_id = $2 AND tenant_id = $3`, [
    icpProfileId,
    projectId,
    req.tenantId,
  ]);
  if (r.rowCount === 0) throw Errors.notFound("ICP profile not found");
  return r.rows[0];
}

/**
 * PATCH /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/:id
 *
 * Edits an ICP profile's criteria. Editing a currently-'approved' profile
 * does NOT silently keep it approved with stale criteria nor silently
 * revert it — per the spec's draft/approved/archived lifecycle, an edit to
 * an approved profile's criteria sends it back to 'draft' so a human must
 * explicitly re-approve the new criteria before the weekly discovery
 * scheduler (gated on status = 'approved', see discoveryAutomation.ts)
 * picks it up again. Editing a draft or archived profile leaves its status
 * unchanged.
 */
icpProfilesRouter.patch("/:id", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const icpProfileId = z.string().uuid().parse((req.params as Record<string, string>).id);
    await assertProjectInTenant(req, projectId);
    const existing = await loadIcpProfileOr404(req, projectId, icpProfileId);
    const body = updateIcpSchema.parse(req.body ?? {});

    const nextStatus = existing.status === "approved" ? "draft" : existing.status;

    const result = await req.tenantDb!.query(
      `UPDATE icp_profiles SET
         name = COALESCE($1, name),
         segment = COALESCE($2, segment),
         description = COALESCE($3, description),
         pain_points = COALESCE($4, pain_points),
         channels = COALESCE($5, channels),
         firmographics = COALESCE($6::jsonb, firmographics),
         decision_maker_titles = COALESCE($7, decision_maker_titles),
         buying_signals = COALESCE($8, buying_signals),
         exclusions = COALESCE($9, exclusions),
         status = $10,
         approved_at = CASE WHEN $10 = 'draft' THEN NULL ELSE approved_at END,
         approved_by = CASE WHEN $10 = 'draft' THEN NULL ELSE approved_by END
       WHERE id = $11 AND project_id = $12 AND tenant_id = $13
       RETURNING *`,
      [
        body.name ?? null,
        body.segment ?? null,
        body.description ?? null,
        body.painPoints ?? null,
        body.channels ?? null,
        body.firmographics ? JSON.stringify(body.firmographics) : null,
        body.decisionMakerTitles ?? null,
        body.buyingSignals ?? null,
        body.exclusions ?? null,
        nextStatus,
        icpProfileId,
        projectId,
        req.tenantId,
      ],
    );

    res.json({ icpProfile: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/:id/regenerate
 *
 * Re-runs AI generation for exactly ONE existing AI-generated draft,
 * replacing its content in place (same row id, so any edits made by the
 * reviewer before regenerating are simply discarded in favor of the new
 * proposal — never merged). Only valid for a profile whose
 * generation_method is 'ai_generated' AND whose status is still 'draft' —
 * regenerating a manually-created profile makes no sense (nothing to
 * "regenerate" from), and regenerating an already-approved profile would
 * silently discard content a human explicitly approved; the existing
 * PATCH/archive/approve endpoints are the only ways to change an approved
 * profile.
 */
icpProfilesRouter.post("/:id/regenerate", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const icpProfileId = z.string().uuid().parse((req.params as Record<string, string>).id);
    await assertProjectInTenant(req, projectId);
    const existing = await loadIcpProfileOr404(req, projectId, icpProfileId);

    if (existing.generation_method !== "ai_generated") {
      throw Errors.badRequest("Only an AI-generated draft can be regenerated — this profile was created manually.");
    }
    if (existing.status !== "draft") {
      throw Errors.conflict(`This profile is "${existing.status}", not "draft" — only a draft can be regenerated.`);
    }

    const generation = await generateIcpCandidates(req.tenantDb!, req.tenantId!, projectId, 1);
    if (generation.status !== "ok" || !generation.candidates || generation.candidates.length === 0) {
      return res.json({ status: generation.status, message: generation.message, icpProfile: null });
    }
    const candidate = generation.candidates[0];

    const takenNamesResult = await req.tenantDb!.query(
      `SELECT name FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND id != $3`,
      [projectId, req.tenantId, icpProfileId],
    );
    const takenNames = new Set((takenNamesResult.rows as { name: string }[]).map((r) => r.name));
    const finalName = disambiguateName(candidate.name, takenNames);

    const firmographics = {
      industry: candidate.industry,
      geography: candidate.geography,
      companySize: candidate.companySize,
      businessModel: candidate.businessModel,
      productsServices: candidate.productsServices,
    };
    const generationContext = {
      provider: generation.providerName,
      model: generation.modelUsed,
      generatedAt: new Date().toISOString(),
      contextSummary: generation.contextSummary,
    };

    const result = await req.tenantDb!.query(
      `UPDATE icp_profiles SET
         name = $1, segment = $2, description = $3, pain_points = $4, firmographics = $5::jsonb,
         decision_maker_titles = $6, buying_signals = $7, exclusions = $8,
         generation_context = $9::jsonb, generation_rationale = $10
       WHERE id = $11 AND project_id = $12 AND tenant_id = $13
       RETURNING *`,
      [
        finalName,
        candidate.segment,
        candidate.description,
        candidate.painPoints,
        JSON.stringify(firmographics),
        candidate.decisionMakerTitles,
        candidate.buyingSignals,
        candidate.exclusions,
        JSON.stringify(generationContext),
        candidate.rationale,
        icpProfileId,
        projectId,
        req.tenantId,
      ],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'icp_profile.regenerated', 'icp_profile', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, icpProfileId],
    );

    res.json({ status: "ok", message: generation.message, icpProfile: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/:id/approve
 *
 * The one place status transitions to 'approved' — a real, explicit human
 * action, never automatic. This is the gate the weekly discovery scheduler
 * (discoveryAutomation.ts / weeklyDiscoveryCron.ts) checks before running
 * any automated discovery against this ICP.
 */
icpProfilesRouter.post("/:id/approve", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const icpProfileId = z.string().uuid().parse((req.params as Record<string, string>).id);
    await assertProjectInTenant(req, projectId);
    const existing = await loadIcpProfileOr404(req, projectId, icpProfileId);
    if (existing.status === "archived") {
      throw Errors.conflict("An archived ICP profile cannot be approved directly — edit it first, which returns it to draft.");
    }

    // First Customer Production Readiness audit (P0.4): this previously did
    // a plain UPDATE with no check for an existing approved row, so two
    // ICPs could be simultaneously status='approved' for the same project
    // — reproduced live with real data, with discoveryAutomation.ts,
    // explainableScoring.ts and competitors.ts each picking a different one
    // as "the" approved ICP. Exactly one ICP can be approved per project:
    // demote any other currently-approved row back to 'draft' in the same
    // transaction as promoting this one, mirroring the is_primary-demotion
    // pattern POST / already uses. Also set is_primary = true (demoting any
    // other primary) so journeyStages.ts's icpSignal — which checks
    // is_primary, not status — stays consistent with the real approval
    // state instead of silently diverging from it.
    await req.tenantDb!.query(
      `UPDATE icp_profiles SET status = 'draft'
       WHERE project_id = $1 AND tenant_id = $2 AND status = 'approved' AND id != $3`,
      [projectId, req.tenantId, icpProfileId],
    );
    await req.tenantDb!.query(
      `UPDATE icp_profiles SET is_primary = false
       WHERE project_id = $1 AND tenant_id = $2 AND is_primary = true AND id != $3`,
      [projectId, req.tenantId, icpProfileId],
    );

    const result = await req.tenantDb!.query(
      `UPDATE icp_profiles SET status = 'approved', approved_at = now(), approved_by = $1, is_primary = true
       WHERE id = $2 AND project_id = $3 AND tenant_id = $4
       RETURNING *`,
      [req.userId, icpProfileId, projectId, req.tenantId],
    );

    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'icp_profile.approved', 'icp_profile', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, icpProfileId],
    );

    res.json({ icpProfile: result.rows[0] });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/v1/tenants/:tenantId/projects/:projectId/icp-profiles/:id/archive
 *
 * Archiving a profile that was the active ICP for an enabled weekly
 * discovery automation is intentionally NOT auto-rewired here to a
 * different ICP — a scheduler tick that finds its configured icp_profile_id
 * no longer 'approved' simply skips that project for the week (see
 * weeklyDiscoveryCron.ts), which is the honest behavior: silently
 * switching a tenant's automation to a different ICP they didn't choose
 * would be worse than pausing it until a human picks a new one.
 */
icpProfilesRouter.post("/:id/archive", async (req, res, next) => {
  try {
    const projectId = z.string().uuid().parse((req.params as Record<string, string>).projectId);
    const icpProfileId = z.string().uuid().parse((req.params as Record<string, string>).id);
    await assertProjectInTenant(req, projectId);
    await loadIcpProfileOr404(req, projectId, icpProfileId);

    const result = await req.tenantDb!.query(
      `UPDATE icp_profiles SET status = 'archived', archived_at = now()
       WHERE id = $1 AND project_id = $2 AND tenant_id = $3
       RETURNING *`,
      [icpProfileId, projectId, req.tenantId],
    );

    // Confirmed gap (AI ICP Generator sprint audit): create/approve both
    // write an audit_events row but archive never did — fixed here to match
    // the same 'icp_profile.<verb>' / entity_type='icp_profile' convention.
    await req.tenantDb!.query(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'user', $2, 'icp_profile.archived', 'icp_profile', $3, '{}'::jsonb)`,
      [req.tenantId, req.userId, icpProfileId],
    );

    res.json({ icpProfile: result.rows[0] });
  } catch (err) {
    next(err);
  }
});
