import { Router, type Request } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth.js";
import { requireTenantMembership } from "../middleware/tenant.js";
import { Errors } from "../lib/httpError.js";
import { INDUSTRY_TEMPLATES, type IndustryKey } from "../lib/industryTemplates.js";
import { env } from "../config/env.js";
import { getLlmProvider } from "../lib/llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "../lib/llmBudget.js";
import { PROMPT_VERSIONS } from "../lib/promptVersions.js";

/**
 * Onboarding wizard (roadmap item 20): "Enter the website, offer and ICP,
 * and the app pre-fills the profile, rubric, pipeline and sequence
 * templates."
 *
 * Mounted at /api/v1/tenants/:tenantId/projects/:projectId/onboarding.
 *
 * Every route here runs inside the request-scoped transaction opened by
 * requireTenantMembership (req.tenantDb) — see middleware/tenant.ts: it is
 * committed on a non-error response and rolled back otherwise, so the
 * multi-table writes POST /apply performs are already atomic without this
 * file needing its own BEGIN/COMMIT.
 */
export const onboardingRouter = Router({ mergeParams: true });
onboardingRouter.use(requireAuth, requireTenantMembership);

const INDUSTRY_KEYS = Object.keys(INDUSTRY_TEMPLATES) as IndustryKey[];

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

/** GET /templates — short previews only, enough for a wizard's industry picker. */
onboardingRouter.get("/templates", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);

    const templates = INDUSTRY_KEYS.map((key) => {
      const t = INDUSTRY_TEMPLATES[key];
      return {
        key,
        label: t.label,
        valuePropositionPreview: t.defaultValueProposition,
        icpProfileNames: t.icpProfiles.map((icp) => icp.name),
        scoringCriteriaCount: t.scoringCriteria.length,
        sequenceStepCount: t.sequenceTemplate.steps.length,
      };
    });

    res.json({ templates });
  } catch (err) {
    next(err);
  }
});

const applySchema = z.object({
  website: z.string().trim().url(),
  offer: z.string().trim().min(1).max(5000),
  industryTemplate: z.enum(INDUSTRY_KEYS as [IndustryKey, ...IndustryKey[]]),
  // Phase 2: richer business-profile fields, collected on wizard Step 1.
  // All optional (kept backward-compatible with any existing caller of this
  // route) and saved onto project_profiles's existing columns/jsonb fields —
  // see packages/db/migrations/006_create_project_profiles.sql; no new
  // column was needed, so no migration was added for this.
  businessName: z.string().trim().max(200).optional(),
  businessDescription: z.string().trim().max(5000).optional(),
  productsServices: z.string().trim().max(5000).optional(),
  targetGeography: z.array(z.string().trim().max(200)).max(50).optional(),
  businessGoals: z.string().trim().max(5000).optional(),
  customerSegments: z.string().trim().max(5000).optional(),
  marketInformation: z.string().trim().max(5000).optional(),
});

/**
 * POST /apply — applies an industry template to this project:
 *   1. Upserts project_profiles (website/offer/industry/company name/target
 *      geography/goals/the rest of the Phase 2 fields, packed into the
 *      existing `metadata` jsonb column — see the applySchema comment above
 *      for exactly which column each field lands in).
 *   2. Inserts the template's ICP profiles, skipping any whose name already
 *      exists for this project (icp_profiles has no DB uniqueness
 *      constraint on (project_id, name) — see
 *      packages/db/migrations/007_create_icp_profiles.sql — so this is an
 *      app-level idempotency guard rather than an ON CONFLICT).
 *   3. Inserts a new scoring_rubrics row. If an active rubric already
 *      exists for the project, the new one is created with is_active:
 *      false instead of silently deactivating tenant-owned config. If a
 *      rubric from *this same template* already exists (by name), it is
 *      left alone and reported rather than duplicated.
 *   4. Best-effort: inserts a sequences row + its sequence_steps, inside a
 *      SAVEPOINT so that if the sequences/sequence_steps tables don't
 *      exist yet (the parallel sequences migration may not have landed),
 *      only that savepoint is rolled back — the rest of this transaction
 *      (profile/ICPs/rubric) still commits. Also skipped (without even
 *      attempting the insert) if a sequence from this template already
 *      exists for the project, by name.
 */
onboardingRouter.post("/apply", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const body = applySchema.parse(req.body);
    const template = INDUSTRY_TEMPLATES[body.industryTemplate];
    const db = req.tenantDb!;
    const notes: string[] = [];

    // 1. project_profiles upsert (mirrors routes/profile.ts PUT, extended
    // with the Phase 2 richer fields — company name and target geography go
    // onto their own existing columns; goals and the remaining free-text
    // fields (description, products/services, customer segments, market
    // information) are packed into the existing `goals`/`metadata` jsonb
    // columns rather than new ones, since none of this data needs to be
    // individually queryable/indexed).
    const goalsJson = body.businessGoals ? { description: body.businessGoals } : {};
    const metadataJson = {
      businessDescription: body.businessDescription ?? null,
      productsServices: body.productsServices ?? null,
      customerSegments: body.customerSegments ?? null,
      marketInformation: body.marketInformation ?? null,
    };
    const profileResult = await db.query(
      `INSERT INTO project_profiles (tenant_id, project_id, industry, website_url, value_proposition, company_name, target_markets, goals, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)
       ON CONFLICT (project_id) DO UPDATE SET
         industry = EXCLUDED.industry,
         website_url = EXCLUDED.website_url,
         value_proposition = EXCLUDED.value_proposition,
         company_name = EXCLUDED.company_name,
         target_markets = EXCLUDED.target_markets,
         goals = EXCLUDED.goals,
         metadata = EXCLUDED.metadata
       RETURNING *`,
      [
        req.tenantId,
        projectId,
        body.industryTemplate,
        body.website,
        body.offer,
        body.businessName ?? null,
        body.targetGeography ?? [],
        JSON.stringify(goalsJson),
        JSON.stringify(metadataJson),
      ],
    );

    // 2. icp_profiles — skip ones that collide by name (case-insensitive,
    // trimmed) with an existing row for this project.
    const existingIcpResult = await db.query(
      `SELECT name, is_primary FROM icp_profiles WHERE tenant_id = $1 AND project_id = $2`,
      [req.tenantId, projectId],
    );
    const existingIcpRows = existingIcpResult.rows as { name: string; is_primary?: boolean }[];
    const existingIcpNames = new Set(existingIcpRows.map((r) => r.name.trim().toLowerCase()));
    const hasExistingPrimaryIcp = existingIcpRows.some((r) => r.is_primary);

    const icpProfilesCreated: unknown[] = [];
    for (const icp of template.icpProfiles) {
      if (existingIcpNames.has(icp.name.trim().toLowerCase())) {
        notes.push(`ICP profile "${icp.name}" already existed, skipped`);
        continue;
      }
      // The first newly-created ICP becomes primary, unless the project
      // already has a primary ICP (never silently reassign that).
      const isPrimary = !hasExistingPrimaryIcp && icpProfilesCreated.length === 0;
      const inserted = await db.query(
        `INSERT INTO icp_profiles (tenant_id, project_id, name, segment, description, pain_points, channels, is_primary)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [req.tenantId, projectId, icp.name, icp.segment, icp.description, icp.painPoints, icp.channels, isPrimary],
      );
      icpProfilesCreated.push(inserted.rows[0]);
    }

    // 3. scoring_rubrics
    const rubricName = `${template.label} starter rubric`;
    const existingByNameResult = await db.query(
      `SELECT * FROM scoring_rubrics WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
      [req.tenantId, projectId, rubricName],
    );

    let rubricCreated: unknown;
    if (existingByNameResult.rowCount && existingByNameResult.rowCount > 0) {
      rubricCreated = existingByNameResult.rows[0];
      notes.push(`A rubric named "${rubricName}" already existed, left untouched`);
    } else {
      const activeRubricResult = await db.query(
        `SELECT 1 FROM scoring_rubrics WHERE tenant_id = $1 AND project_id = $2 AND is_active = true LIMIT 1`,
        [req.tenantId, projectId],
      );
      const hasExistingActiveRubric = (activeRubricResult.rowCount ?? 0) > 0;
      if (hasExistingActiveRubric) {
        notes.push("An active rubric already existed for this project; the new rubric was created as inactive rather than replacing it");
      }

      const rubricResult = await db.query(
        `INSERT INTO scoring_rubrics (tenant_id, project_id, name, criteria, is_active)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         RETURNING *`,
        [req.tenantId, projectId, rubricName, JSON.stringify(template.scoringCriteria), !hasExistingActiveRubric],
      );
      rubricCreated = rubricResult.rows[0];
    }

    // 4. sequences + sequence_steps — best-effort; the parallel migration
    // creating these tables may not have landed yet. The whole check (does
    // a sequence from this template already exist?) + insert runs inside
    // one SAVEPOINT: if "relation does not exist" (42P01) is thrown at any
    // point, we roll back to the savepoint (not the whole transaction) so
    // the profile/ICP/rubric writes above still commit, and just note the
    // skip instead of failing the request.
    let sequenceCreated: unknown = null;
    const sequenceName = template.sequenceTemplate.name;

    await db.query("SAVEPOINT onboarding_sequence");
    try {
      const existingSequenceResult = await db.query(
        `SELECT * FROM sequences WHERE tenant_id = $1 AND project_id = $2 AND name = $3 LIMIT 1`,
        [req.tenantId, projectId, sequenceName],
      );

      if (existingSequenceResult.rowCount && existingSequenceResult.rowCount > 0) {
        sequenceCreated = existingSequenceResult.rows[0];
        notes.push(`A sequence named "${sequenceName}" already existed, left untouched`);
      } else {
        const sequenceResult = await db.query(
          `INSERT INTO sequences (tenant_id, project_id, name, is_active)
           VALUES ($1, $2, $3, true)
           RETURNING *`,
          [req.tenantId, projectId, sequenceName],
        );
        const sequenceRow = sequenceResult.rows[0];

        const stepRows: unknown[] = [];
        for (let i = 0; i < template.sequenceTemplate.steps.length; i++) {
          const step = template.sequenceTemplate.steps[i];
          const stepResult = await db.query(
            `INSERT INTO sequence_steps (tenant_id, sequence_id, step_order, day_offset, step_type, task_instructions)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING *`,
            [req.tenantId, sequenceRow.id, i, step.dayOffset, step.stepType, step.taskInstructions ?? null],
          );
          stepRows.push(stepResult.rows[0]);
        }

        sequenceCreated = { ...sequenceRow, steps: stepRows };
      }

      await db.query("RELEASE SAVEPOINT onboarding_sequence");
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT onboarding_sequence").catch(() => undefined);
      const code = (err as { code?: string } | undefined)?.code;
      if (code === "42P01") {
        sequenceCreated = null;
        notes.push("sequences table not available yet, skipped");
      } else {
        throw err;
      }
    }

    res.status(201).json({
      profileUpdated: true,
      profile: profileResult.rows[0],
      icpProfilesCreated,
      rubricCreated,
      sequenceCreated,
      notes,
    });
  } catch (err) {
    next(err);
  }
});

const RECOMMENDATION_CATEGORIES = [
  "Ideal customer profile",
  "Target market",
  "Customer segments",
  "Competitor positioning",
  "Marketing channels",
  "Lead generation strategies",
  "Content opportunities",
  "Customer acquisition",
  "Sales conversion",
  "Growth opportunities",
] as const;

const recommendationSchema = z.object({
  category: z.string(),
  title: z.string(),
  explanation: z.string(),
  whyRelevant: z.string(),
  evidence: z.string(),
  expectedBenefit: z.string(),
  priority: z.enum(["high", "medium", "low"]),
  suggestedAction: z.string(),
  requiresApproval: z.boolean(),
});

/** Model id for whichever provider getLlmProvider() actually picked — for honest provenance, not a guess. */
function providerModelName(providerName: string): string {
  switch (providerName) {
    case "anthropic":
      return env.anthropicModel;
    case "openai":
      return env.openaiModel;
    case "grok":
      return env.grokModel;
    case "gemini":
      return env.geminiModel;
    case "groq":
      return env.groqModel;
    default:
      return "unknown";
  }
}

/**
 * GET /ai-recommendations — genuine LLM-generated growth recommendations,
 * grounded only in this project's own real, already-saved data: the full
 * Phase 2 business profile (name, website, industry, offer, description,
 * products/services, target geography, goals, customer segments, market
 * information) plus existing ICPs — never anything wider. Never fabricates
 * a recommendation: with no LLM provider configured, no profile saved yet,
 * a provider HTTP/network/timeout failure, or a malformed/non-JSON/
 * schema-mismatched model response, this returns an honest `status` and an
 * empty list instead of templated/fake content.
 */
onboardingRouter.get("/ai-recommendations", async (req, res, next) => {
  try {
    const projectId = paramId(req, "projectId");
    await assertProjectInTenant(req, projectId);
    const db = req.tenantDb!;

    const provider = getLlmProvider();
    if (!provider.isConfigured) {
      return res.json({ status: "not_configured", recommendations: [] });
    }

    // Core Hardening Sprint Priority 4: this real LLM call path had no
    // budget check or usage recording at all — confirmed via a repo-wide
    // audit as the one genuine gap in this codebase's otherwise-consistent
    // isLlmBudgetExceeded-before/recordLlmUsage-after pattern (see
    // lib/agentPlatform/core/agentRunner.ts for the established convention
    // this now matches).
    if (await isLlmBudgetExceeded(db, req.tenantId!)) {
      return res.json({ status: "budget_exceeded", recommendations: [] });
    }

    const profileResult = await db.query(
      `SELECT industry, website_url, value_proposition, company_name, target_markets, goals, metadata
       FROM project_profiles WHERE project_id = $1 AND tenant_id = $2`,
      [projectId, req.tenantId],
    );
    const profile = profileResult.rows[0] as
      | {
          industry: string | null;
          website_url: string | null;
          value_proposition: string | null;
          company_name: string | null;
          target_markets: string[] | null;
          goals: { description?: string } | null;
          metadata: {
            businessDescription?: string | null;
            productsServices?: string | null;
            customerSegments?: string | null;
            marketInformation?: string | null;
          } | null;
        }
      | undefined;
    if (!profile) {
      return res.json({ status: "no_profile", recommendations: [] });
    }

    const icpResult = await db.query(
      `SELECT name, segment FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 ORDER BY created_at ASC`,
      [projectId, req.tenantId],
    );
    const icps = icpResult.rows as { name: string; segment: string | null }[];

    // Phase 2: feed the richer saved business profile (name, description,
    // products/services, target geography, goals, customer segments, market
    // information) in addition to website/industry/offer/ICPs — every line
    // still comes straight from a real saved column/jsonb field, "not
    // provided" standing in rather than ever inventing a value.
    const contextLines = [
      `Business name: ${profile.company_name ?? "not provided"}`,
      `Website: ${profile.website_url ?? "not provided"}`,
      `Industry: ${profile.industry ?? "not provided"}`,
      `Offer / value proposition: ${profile.value_proposition ?? "not provided"}`,
      `Business description: ${profile.metadata?.businessDescription ?? "not provided"}`,
      `Products / services: ${profile.metadata?.productsServices ?? "not provided"}`,
      `Target geography: ${profile.target_markets && profile.target_markets.length > 0 ? profile.target_markets.join(", ") : "not provided"}`,
      `Business goals: ${profile.goals?.description ?? "not provided"}`,
      `Customer segments: ${profile.metadata?.customerSegments ?? "not provided"}`,
      `Market information: ${profile.metadata?.marketInformation ?? "not provided"}`,
      icps.length > 0
        ? `Existing ICP profiles: ${icps.map((i) => (i.segment ? `${i.name} (${i.segment})` : i.name)).join("; ")}`
        : "No ICP profiles configured yet.",
    ];
    const context = contextLines.join("\n");

    const prompt = `You are a B2B growth strategist. Based ONLY on the real business information below, propose one concrete recommendation for each of these ${RECOMMENDATION_CATEGORIES.length} categories: ${RECOMMENDATION_CATEGORIES.join(", ")}.

Business information:
${context}

Respond with ONLY a JSON array (no prose, no markdown code fences), one object per category, each shaped exactly as:
{"category": string, "title": string, "explanation": string, "whyRelevant": string, "evidence": string, "expectedBenefit": string, "priority": "high"|"medium"|"low", "suggestedAction": string, "requiresApproval": boolean}

Never invent facts (competitor names, market size, statistics) that are not implied by the business information above — if evidence is thin, say so plainly in "evidence" instead of fabricating specifics. Set "requiresApproval" true only for a suggestion that would change the account's live configuration or contact real prospects; false for a suggestion the user just reads.`;

    // 10 categories x 9 text fields each routinely runs past 3000 tokens and
    // gets cut off mid-JSON — raised the budget and added one corrective
    // retry (same one-shot-retry shape as campaignGenerator.ts's
    // attemptGeneration/SYSTEM_PROMPT pattern) instead of failing on the
    // first parse error.
    async function attempt(correctivePrompt?: string): Promise<{ text: string } | { error: string }> {
      try {
        const completion = await provider.complete(correctivePrompt ?? prompt, {
          maxTokens: 6000,
          systemPrompt: "Respond with raw JSON only, no prose and no markdown code fences.",
        });
        // Recorded for every real completion that succeeds — including the
        // corrective retry, which is a second, real, separately-billed call.
        await recordLlmUsage(db, req.tenantId!, projectId, completion, {
          feature: "onboarding_ai_recommendations",
          promptVersion: PROMPT_VERSIONS.onboardingAiRecommendations,
        });
        return { text: completion.text };
      } catch {
        return { error: "The AI provider request failed. Try again." };
      }
    }

    function tryParse(text: string): { data: z.infer<typeof recommendationSchema>[] } | { error: string } {
      let parsedJson: unknown;
      try {
        const jsonText = text.trim().replace(/^```(?:json)?\s*|```$/g, "");
        parsedJson = JSON.parse(jsonText);
      } catch {
        return { error: "The AI response could not be parsed." };
      }
      const arrayResult = z.array(recommendationSchema).safeParse(parsedJson);
      if (!arrayResult.success) {
        return { error: "The AI response did not match the expected format." };
      }
      return { data: arrayResult.data };
    }

    const first = await attempt();
    if ("error" in first) {
      return res.json({ status: "error", message: first.error, recommendations: [] });
    }

    let parsed = tryParse(first.text);
    if ("error" in parsed) {
      const correctivePrompt = `${prompt}\n\nYour previous response could not be used: ${parsed.error}\nYour previous response was:\n${first.text}\n\nRespond again with ONLY the corrected, valid JSON array — nothing else.`;
      const second = await attempt(correctivePrompt);
      if ("error" in second) {
        return res.json({ status: "error", message: second.error, recommendations: [] });
      }
      parsed = tryParse(second.text);
      if ("error" in parsed) {
        return res.json({
          status: "error",
          message: `${parsed.error} Try again, or use manual onboarding.`,
          recommendations: [],
        });
      }
    }
    res.json({
      status: "ok",
      recommendations: parsed.data,
      provenance: {
        provider: provider.name,
        model: providerModelName(provider.name),
        generatedAt: new Date().toISOString(),
        inputContextSummary: context,
      },
    });
  } catch (err) {
    next(err);
  }
});
