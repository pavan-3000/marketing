import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";

/**
 * icpGenerator.ts — AI-Powered ICP Generator (Stage 4 sprint). Turns a
 * project's real, saved business profile (project_profiles + its metadata
 * jsonb, plus the latest growth_analyses row when one exists — never a
 * fresh crawl, reusing exactly what growthAnalyzer.ts's own accept-icp flow
 * already relies on) into EXACTLY the caller-requested number of candidate
 * ICP profiles, via ONE LLM call (plus at most one corrective retry) —
 * same architecture as campaignGenerator.ts's generateCampaignProposals,
 * reused deliberately rather than inventing a second generation framework:
 * not_configured/budget_exceeded/error status union, zod-validated
 * structured JSON output, real token usage recorded via llmBudget.ts.
 *
 * This is a NEW, third system distinct from the two that already touch
 * icp_profiles:
 *   - growthAnalyzer.ts's accept-icp: deterministic keyword-dictionary
 *     heuristics over crawled website text — no LLM involved at all.
 *   - icpResearchAgent.ts: a real LLM agent, but it narrates EXISTING
 *     icp_profiles' conversion performance — it never proposes new
 *     firmographics.
 * Every candidate this module proposes is returned to the caller for
 * review/insertion as a 'draft' icp_profiles row — this module itself never
 * writes to the database; see routes/icpProfiles.ts's POST /generate and
 * POST /:id/regenerate for the persistence layer.
 */

const icpCandidateSchema = z.object({
  name: z.string().trim().min(1).max(200),
  segment: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(2000),
  industry: z.string().trim().max(200).nullable(),
  geography: z.string().trim().max(200).nullable(),
  companySize: z.string().trim().max(200).nullable(),
  businessModel: z.string().trim().max(200).nullable(),
  productsServices: z.string().trim().max(1000).nullable(),
  painPoints: z.array(z.string().trim().max(500)).max(10),
  decisionMakerTitles: z.array(z.string().trim().max(200)).max(10),
  buyingSignals: z.array(z.string().trim().max(500)).max(10),
  exclusions: z.array(z.string().trim().max(500)).max(10),
  rationale: z.string().trim().min(1).max(1500),
});

export type IcpCandidate = z.infer<typeof icpCandidateSchema>;

export const MIN_ICP_QUANTITY = 1;
export const MAX_ICP_QUANTITY = 5;
const DEFAULT_ICP_QUANTITY = 3;

function clampQuantity(quantity: number | undefined): number {
  if (quantity === undefined || !Number.isFinite(quantity)) return DEFAULT_ICP_QUANTITY;
  return Math.min(MAX_ICP_QUANTITY, Math.max(MIN_ICP_QUANTITY, Math.round(quantity)));
}

function candidatesArraySchemaFor(quantity: number) {
  return z.array(icpCandidateSchema).min(1).max(quantity);
}

export interface IcpGenerationContext {
  companyName: string | null;
  websiteUrl: string | null;
  industry: string | null;
  valueProposition: string | null;
  targetMarkets: string[];
  businessDescription: string | null;
  productsServices: string | null;
  customerSegments: string | null;
  marketInformation: string | null;
  websiteProductsServices: string[];
  websiteValuePropositions: string[];
  websiteTargetAudienceSignals: string[];
  existingIcpNames: string[];
}

/**
 * Loads EXACTLY the real, already-saved fields this generator is allowed to
 * ground on — project_profiles (+ its metadata jsonb onboarding fields) and
 * the most recent growth_analyses row for this project, if one exists.
 * Never crawls anything itself. `existingIcpNames` lets the prompt ask the
 * model to avoid proposing a segment that duplicates one already saved.
 */
export async function gatherIcpGenerationContext(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  projectId: string,
): Promise<IcpGenerationContext> {
  const profileResult = await tenantDb.query(
    `SELECT company_name, website_url, industry, value_proposition, target_markets, metadata
     FROM project_profiles WHERE project_id = $1 AND tenant_id = $2`,
    [projectId, tenantId],
  );
  const profile = profileResult.rows[0] as
    | {
        company_name: string | null;
        website_url: string | null;
        industry: string | null;
        value_proposition: string | null;
        target_markets: string[] | null;
        metadata: {
          businessDescription?: string | null;
          productsServices?: string | null;
          customerSegments?: string | null;
          marketInformation?: string | null;
        } | null;
      }
    | undefined;

  const analysisResult = await tenantDb.query(
    `SELECT products_services, value_propositions, target_audience_signals
     FROM growth_analyses WHERE project_id = $1 AND tenant_id = $2 AND status != 'failed'
     ORDER BY created_at DESC LIMIT 1`,
    [projectId, tenantId],
  );
  const analysis = analysisResult.rows[0] as
    | { products_services: string[] | null; value_propositions: string[] | null; target_audience_signals: string[] | null }
    | undefined;

  const icpResult = await tenantDb.query(
    `SELECT name FROM icp_profiles WHERE project_id = $1 AND tenant_id = $2 AND status != 'archived'`,
    [projectId, tenantId],
  );

  return {
    companyName: profile?.company_name ?? null,
    websiteUrl: profile?.website_url ?? null,
    industry: profile?.industry ?? null,
    valueProposition: profile?.value_proposition ?? null,
    targetMarkets: profile?.target_markets ?? [],
    businessDescription: profile?.metadata?.businessDescription ?? null,
    productsServices: profile?.metadata?.productsServices ?? null,
    customerSegments: profile?.metadata?.customerSegments ?? null,
    marketInformation: profile?.metadata?.marketInformation ?? null,
    websiteProductsServices: analysis?.products_services ?? [],
    websiteValuePropositions: analysis?.value_propositions ?? [],
    websiteTargetAudienceSignals: analysis?.target_audience_signals ?? [],
    existingIcpNames: (icpResult.rows as { name: string }[]).map((r) => r.name),
  };
}

/** Human-readable summary of exactly what was fed to the model — "not
 * provided" standing in rather than ever omitting a line or inventing a
 * value, same honesty convention as onboarding.ts's ai-recommendations
 * context block. Also the string persisted into icp_profiles.
 * generation_context.contextSummary for later audit. */
export function summarizeIcpGenerationContext(context: IcpGenerationContext): string {
  const lines = [
    `Business name: ${context.companyName ?? "not provided"}`,
    `Website: ${context.websiteUrl ?? "not provided"}`,
    `Industry: ${context.industry ?? "not provided"}`,
    `Value proposition: ${context.valueProposition ?? "not provided"}`,
    `Business description: ${context.businessDescription ?? "not provided"}`,
    `Products / services (as described by the customer): ${context.productsServices ?? "not provided"}`,
    `Customer segments (as described by the customer): ${context.customerSegments ?? "not provided"}`,
    `Market information: ${context.marketInformation ?? "not provided"}`,
    `Target geography: ${context.targetMarkets.length > 0 ? context.targetMarkets.join(", ") : "not provided"}`,
    `Products/services detected on the customer's own website (real crawl): ${
      context.websiteProductsServices.length > 0 ? context.websiteProductsServices.join(", ") : "not available"
    }`,
    `Value propositions found on the customer's own website (real crawl): ${
      context.websiteValuePropositions.length > 0 ? context.websiteValuePropositions.join(" | ") : "not available"
    }`,
    `Target audience signals found on the customer's own website (real crawl): ${
      context.websiteTargetAudienceSignals.length > 0 ? context.websiteTargetAudienceSignals.join(", ") : "not available"
    }`,
    context.existingIcpNames.length > 0
      ? `Existing ICP profile names for this project (propose DIFFERENT segments, do not duplicate these): ${context.existingIcpNames.join(", ")}`
      : "No ICP profiles exist for this project yet.",
  ];
  return lines.join("\n");
}

function buildSystemPrompt(quantity: number): string {
  return `You are a B2B go-to-market strategist generating Ideal Customer Profile (ICP) proposals for a small business using the DevLauch platform.

CRITICAL RULES (violating any of these makes your output unusable):
1. Output ONLY a JSON array of EXACTLY ${quantity} ICP object${quantity === 1 ? "" : "s"} — not fewer, not more, unless you genuinely cannot responsibly propose ${quantity} DISTINCT, non-overlapping customer segments from the information given (in that case, return as many as you can honestly support and explain the shortfall in the last one's "rationale"). No markdown fences, no prose before or after — just the raw JSON array.
2. Every object must match this exact shape: name (string, a short descriptive ICP name e.g. "Mid-Market SaaS Engineering Teams"), segment (string, a short segment label), description (string, 2-4 sentences describing this customer type), industry (string or null), geography (string or null), companySize (string or null, e.g. "50-500 employees"), businessModel (string or null, e.g. "B2B SaaS"), productsServices (string or null — what of the seller's offering this segment specifically needs), painPoints (string array, 2-5 real customer problems this segment has), decisionMakerTitles (string array, 1-5 real job titles who would buy), buyingSignals (string array, 0-5 observable signals that this segment is ready to buy), exclusions (string array, 0-5 disqualifying criteria for this segment), rationale (string — why THIS specific segment is a good fit for THIS business, referencing the business information given).
3. Each of the ${quantity} profiles must target a MEANINGFULLY DIFFERENT segment (different industry, size, or use case) — never ${quantity} near-duplicates of the same customer type.
4. NEVER invent facts about the business that are not stated or implied in the information below. If a field (industry, geography, company size) cannot be reasonably inferred, use null rather than guessing.
5. Do not propose a segment whose name duplicates an existing ICP profile name listed below.`;
}

function extractJsonArrayText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

interface AttemptResult {
  candidates: IcpCandidate[] | null;
  rawText: string;
  parseError: string | null;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

async function attemptGeneration(prompt: string, systemPrompt: string, quantity: number, maxTokens: number): Promise<AttemptResult> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.6, systemPrompt });
  const jsonText = extractJsonArrayText(result.text);
  let candidate: unknown;
  try {
    candidate = JSON.parse(jsonText);
  } catch (err) {
    return {
      candidates: null,
      rawText: result.text,
      parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  const parsed = candidatesArraySchemaFor(quantity).safeParse(candidate);
  if (!parsed.success) {
    return {
      candidates: null,
      rawText: result.text,
      parseError: parsed.error.message,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  return {
    candidates: parsed.data,
    rawText: result.text,
    parseError: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    model: result.model,
  };
}

const BASE_OUTPUT_TOKENS = 400;
const TOKENS_PER_CANDIDATE = 700;
function maxTokensFor(quantity: number): number {
  return BASE_OUTPUT_TOKENS + quantity * TOKENS_PER_CANDIDATE;
}

export type IcpGenerationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface IcpGenerationResult {
  status: IcpGenerationStatus;
  candidates: IcpCandidate[] | null;
  providerName: string | null;
  message: string | null;
  requestedQuantity: number;
  actualQuantity: number;
  modelUsed: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  contextSummary: string;
}

/**
 * Generates EXACTLY `quantity` (1-5) candidate ICP profiles grounded in this
 * project's real saved business profile. Never throws — every failure mode
 * resolves to an honest non-"ok" status so callers never fabricate a
 * candidate list. Candidates are NOT persisted here — see
 * routes/icpProfiles.ts.
 */
export async function generateIcpCandidates(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  quantity?: number,
): Promise<IcpGenerationResult> {
  const requestedQuantity = clampQuantity(quantity);
  const context = await gatherIcpGenerationContext(tenantDb, tenantId, projectId);
  const contextSummary = summarizeIcpGenerationContext(context);

  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "not_configured",
      candidates: null,
      providerName: null,
      message: "No LLM provider is configured, so AI ICP generation is unavailable. Use manual ICP creation instead.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "budget_exceeded",
      candidates: null,
      providerName: provider.name,
      message: "This tenant's monthly LLM token budget has been reached. AI ICP generation is paused until next month, or use manual creation.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }

  const prompt = `Here is the real, saved business information for this project:\n\n${contextSummary}\n\nGenerate EXACTLY ${requestedQuantity} distinct ICP profile${requestedQuantity === 1 ? "" : "s"} now, as a JSON array, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt(requestedQuantity);
  const maxTokens = maxTokensFor(requestedQuantity);

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, requestedQuantity, maxTokens);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;
    if (!attempt.candidates && attempt.parseError) {
      const correctivePrompt = `${prompt}\n\nYour previous response could not be parsed: ${attempt.parseError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON array of EXACTLY ${requestedQuantity} profile${requestedQuantity === 1 ? "" : "s"} — nothing else.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, requestedQuantity, maxTokens);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "icp_generation", requestedQuantity },
    );
    const usage = totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.candidates) {
      logger.warn({ tenantId, projectId, parseError: attempt.parseError }, "icpGenerator: LLM output failed validation after retry");
      return {
        status: "error",
        candidates: null,
        providerName: provider.name,
        message: "The AI provider's response could not be parsed into valid ICP profiles after a retry. Try again, or use manual creation.",
        requestedQuantity,
        actualQuantity: 0,
        modelUsed: attempt.model ?? null,
        usage,
        contextSummary,
      };
    }

    const actualQuantity = attempt.candidates.length;
    const shortfallMessage =
      actualQuantity < requestedQuantity
        ? `You asked for ${requestedQuantity} ICP profile${requestedQuantity === 1 ? "" : "s"}; the AI provider only returned ${actualQuantity} it could honestly support from the available data.`
        : null;

    return {
      status: "ok",
      candidates: attempt.candidates,
      providerName: provider.name,
      message: shortfallMessage,
      requestedQuantity,
      actualQuantity,
      modelUsed: attempt.model ?? null,
      usage,
      contextSummary,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "icpGenerator: LLM ICP generation failed");
    return {
      status: "error",
      candidates: null,
      providerName: provider.name,
      message: "The AI provider request failed. Try again, or use manual creation.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }
}
