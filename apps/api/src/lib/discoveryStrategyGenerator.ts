import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import { gatherIcpGenerationContext, summarizeIcpGenerationContext, type IcpGenerationContext } from "./icpGenerator.js";
import { extractFirmographicProfile, type IcpProfileRowLike } from "./icpOverlapDetection.js";
import {
  resolveIcpDirectoryCategory,
  resolveIcpGeography,
  buildIcpSearchQuery,
  type IcpForRecommendations,
} from "./discoverySourceRecommendations.js";

/**
 * discoveryStrategyGenerator.ts — Prospect Discovery AI Strategy (redesign
 * sprint). Turns a project's already-saved business profile + growth
 * analysis + competitors + ONE approved ICP's own saved firmographics into a
 * reviewable discovery targeting configuration (target company types,
 * industry/geography, decision-maker roles, search keywords, exclusions,
 * fit criteria) — so Prospect Discovery never asks a customer to re-enter
 * industry/geography/company-name by hand.
 *
 * Same architecture as icpGenerator.ts's generateIcpCandidates: a
 * not_configured/budget_exceeded/error/ok status union, ONE LLM call plus at
 * most one corrective retry, zod-validated JSON output, real token usage
 * recorded via llmBudget.ts, and a deterministic fallback (built from the
 * ICP's own real saved fields plus discoverySourceRecommendations.ts's
 * existing resolvers) whenever no LLM is configured, the budget is
 * exceeded, or the model's output can't be parsed even after a retry — so
 * this never blocks on AI availability and never fabricates a fact. The
 * deterministic fallback intentionally leaves `companyCharacteristics` empty
 * rather than guessing — that field only comes from the ICP's own saved
 * description/pain points when a human (or the AI) has actually written
 * them out, never invented from the category alone.
 *
 * `recommendedSources` in the output is advisory text only (a category +
 * reason) — it is NEVER written directly into discovery_sources.config.
 * Actually creating sources stays the job of the existing, already-tested
 * POST /discovery-sources/setup-recommended endpoint (routes/discovery.ts),
 * which independently re-derives category/credential availability from the
 * ICP itself. This keeps a hallucinated or stale AI recommendation from ever
 * reaching a real discovery_sources row.
 */

const recommendedSourceSchema = z.object({
  category: z.enum(["public_directory", "tavily", "apollo", "exa", "serpapi", "serper", "searxng"]),
  reason: z.string().trim().min(1).max(400),
});

const discoveryStrategySchema = z.object({
  targetCompanyTypes: z.array(z.string().trim().min(1).max(200)).min(1).max(8),
  industry: z.string().trim().max(200).nullable(),
  subIndustry: z.string().trim().max(200).nullable(),
  geography: z.string().trim().max(200).nullable(),
  companyCharacteristics: z.array(z.string().trim().max(300)).max(8),
  companySize: z.string().trim().max(200).nullable(),
  decisionMakerTitles: z.array(z.string().trim().min(1).max(200)).min(1).max(8),
  searchKeywords: z.array(z.string().trim().min(1).max(200)).min(1).max(12),
  recommendedSources: z.array(recommendedSourceSchema).max(5),
  exclusions: z.array(z.string().trim().max(300)).max(8),
  icpFitCriteria: z.string().trim().max(1000).nullable(),
  rationale: z.string().trim().min(1).max(1500),
});

export type DiscoveryStrategyFields = z.infer<typeof discoveryStrategySchema>;

export interface DiscoveryTargetIcp extends IcpProfileRowLike {
  id: string;
  exclusions?: string[] | null;
}

export interface DiscoveryStrategyContext {
  business: IcpGenerationContext;
  icpName: string;
  icpSegment: string | null;
  icpDescription: string | null;
  icpIndustries: string[];
  icpGeographies: string[];
  icpDecisionMakerTitles: string[];
  icpPainPoints: string[];
  icpBuyingSignals: string[];
  icpExclusions: string[];
  competitorNames: string[];
}

/**
 * Loads the real business context already gathered for ICP generation (see
 * icpGenerator.ts's doc comment for exactly which tables that covers), plus
 * this specific approved ICP's own saved fields and the project's saved
 * competitor list (name only — never a fresh crawl). Never queries anything
 * this generator isn't allowed to ground on.
 */
export async function gatherDiscoveryStrategyContext(
  tenantDb: Pick<pg.PoolClient, "query">,
  tenantId: string,
  projectId: string,
  icp: DiscoveryTargetIcp,
): Promise<DiscoveryStrategyContext> {
  const business = await gatherIcpGenerationContext(tenantDb, tenantId, projectId);
  const firmographics = extractFirmographicProfile(icp);

  const competitorsResult = await tenantDb.query(
    `SELECT name FROM competitors WHERE tenant_id = $1 AND project_id = $2 AND is_active = true
     ORDER BY created_at ASC LIMIT 5`,
    [tenantId, projectId],
  );

  return {
    business,
    icpName: icp.name,
    icpSegment: icp.segment ?? null,
    icpDescription: icp.description ?? null,
    icpIndustries: firmographics.industries,
    icpGeographies: firmographics.geographies,
    icpDecisionMakerTitles: firmographics.decisionMakerTitles,
    icpPainPoints: firmographics.painPoints,
    icpBuyingSignals: firmographics.buyingSignals,
    icpExclusions: icp.exclusions ?? [],
    competitorNames: (competitorsResult.rows as { name: string }[]).map((r) => r.name),
  };
}

export function summarizeDiscoveryStrategyContext(context: DiscoveryStrategyContext): string {
  const lines = [
    summarizeIcpGenerationContext(context.business),
    "",
    `Approved ICP to target: ${context.icpName}${context.icpSegment ? ` (segment: ${context.icpSegment})` : ""}`,
    `ICP description: ${context.icpDescription ?? "not provided"}`,
    `ICP saved industries: ${context.icpIndustries.length > 0 ? context.icpIndustries.join(", ") : "not provided"}`,
    `ICP saved geography: ${context.icpGeographies.length > 0 ? context.icpGeographies.join(", ") : "not provided"}`,
    `ICP saved decision-maker titles: ${context.icpDecisionMakerTitles.length > 0 ? context.icpDecisionMakerTitles.join(", ") : "not provided"}`,
    `ICP saved pain points: ${context.icpPainPoints.length > 0 ? context.icpPainPoints.join(", ") : "not provided"}`,
    `ICP saved buying signals: ${context.icpBuyingSignals.length > 0 ? context.icpBuyingSignals.join(", ") : "not provided"}`,
    `ICP saved exclusions: ${context.icpExclusions.length > 0 ? context.icpExclusions.join(", ") : "not provided"}`,
    context.competitorNames.length > 0
      ? `Tracked competitors: ${context.competitorNames.join(", ")}`
      : "No competitors tracked for this project.",
  ];
  return lines.join("\n");
}

function buildSystemPrompt(): string {
  return `You are a B2B go-to-market researcher preparing a prospect-discovery targeting configuration for a small business using the DevLauch platform, for ONE specific already-approved Ideal Customer Profile (ICP).

CRITICAL RULES (violating any of these makes your output unusable):
1. Output ONLY one JSON object — no markdown fences, no prose before or after.
2. The object must match this exact shape: targetCompanyTypes (string array, 1-8, the kinds of organizations to search for — e.g. "Engineering colleges", "Technical institutions"), industry (string or null), subIndustry (string or null), geography (string or null — use the ICP's own saved geography if provided, never invent a place), companyCharacteristics (string array, 0-8, observable traits of a good-fit company — ONLY include traits actually supported by the business/ICP information given, leave empty if none are), companySize (string or null), decisionMakerTitles (string array, 1-8 real job titles — prefer the ICP's own saved titles, you may add closely related ones), searchKeywords (string array, 1-12 short search terms/phrases a discovery tool would use), recommendedSources (array of 0-5 objects {category: one of "public_directory"|"tavily"|"apollo"|"exa"|"serpapi"|"serper"|"searxng", reason: string} — explain WHY that source type fits this ICP: "public_directory" for physical/mappable institutions, "apollo" for company/contact search, "tavily"/"serper"/"serpapi" for broad general web research, "exa" for semantic/neural search when the targeting is conceptual rather than keyword-based (e.g. "colleges with strong industry placement records"), "searxng" only when self-hosted/privacy-preserving search is specifically relevant — never recommend more than one or two general web-search categories unless they genuinely serve different angles), exclusions (string array, 0-8 disqualifying conditions — prefer the ICP's own saved exclusions), icpFitCriteria (string or null, 1-3 sentences describing what makes a discovered organization a strong fit for this ICP), rationale (string, 2-4 sentences explaining your reasoning, citing the real business/ICP information you were given).
3. NEVER invent a fact about the business or the ICP that is not stated or implied in the information below. If something cannot be reasonably inferred, use null or an empty array rather than guessing.
4. Ground every field in the ICP's own saved name/segment/description/firmographics first; only add business-profile context (products/services, competitors) to sharpen the targeting, never to override what the ICP already says.`;
}

function extractJsonObjectText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end !== -1 && end > start) return text.slice(start, end + 1);
  return text;
}

interface AttemptResult {
  fields: DiscoveryStrategyFields | null;
  rawText: string;
  parseError: string | null;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}

async function attemptGeneration(prompt: string, systemPrompt: string, maxTokens: number): Promise<AttemptResult> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.4, systemPrompt });
  const jsonText = extractJsonObjectText(result.text);
  let candidate: unknown;
  try {
    candidate = JSON.parse(jsonText);
  } catch (err) {
    return {
      fields: null,
      rawText: result.text,
      parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  const parsed = discoveryStrategySchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      fields: null,
      rawText: result.text,
      parseError: parsed.error.message,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  return {
    fields: parsed.data,
    rawText: result.text,
    parseError: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    model: result.model,
  };
}

const MAX_OUTPUT_TOKENS = 1400;

export type DiscoveryStrategyStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface DiscoveryStrategyGenerationResult {
  status: DiscoveryStrategyStatus;
  source: "ai_generated" | "deterministic_fallback";
  fields: DiscoveryStrategyFields;
  providerName: string | null;
  message: string | null;
  modelUsed: string | null;
  usage: { inputTokens: number; outputTokens: number } | null;
  contextSummary: string;
}

/**
 * Builds the deterministic (no-LLM) fallback strategy entirely from the
 * ICP's own real saved fields plus discoverySourceRecommendations.ts's
 * existing, already-tested resolvers — never a guessed industry/geography,
 * and companyCharacteristics is left empty rather than invented.
 */
export function buildDeterministicStrategy(context: DiscoveryStrategyContext, icpForRecommendations: IcpForRecommendations): DiscoveryStrategyFields {
  const directoryMatch = resolveIcpDirectoryCategory(icpForRecommendations);
  const geography = resolveIcpGeography(icpForRecommendations);
  const searchQuery = buildIcpSearchQuery(icpForRecommendations);

  const recommendedSources: DiscoveryStrategyFields["recommendedSources"] = [];
  if (directoryMatch.category) {
    recommendedSources.push({
      category: "public_directory",
      reason: `"${context.icpName}" maps to the "${directoryMatch.category}" business/institution directory category.`,
    });
  }
  recommendedSources.push({
    category: "tavily",
    reason: "Broad public web research for organizations matching this ICP's saved name and geography.",
  });
  recommendedSources.push({
    category: "apollo",
    reason: "Company and contact search for organizations matching this ICP's saved name and geography.",
  });
  recommendedSources.push({
    category: "exa",
    reason: "Semantic web search — useful for conceptual matches this ICP's saved description implies, not just exact keyword hits.",
  });

  return {
    targetCompanyTypes: context.icpIndustries.length > 0 ? context.icpIndustries : [context.icpName],
    industry: directoryMatch.category ?? context.icpIndustries[0] ?? null,
    subIndustry: null,
    geography: geography ?? context.icpGeographies[0] ?? null,
    companyCharacteristics: [],
    companySize: null,
    decisionMakerTitles: context.icpDecisionMakerTitles,
    searchKeywords: [searchQuery],
    recommendedSources,
    exclusions: context.icpExclusions,
    icpFitCriteria: context.icpDescription,
    rationale: `Generated directly from "${context.icpName}"'s saved firmographics and discovery search pattern — no AI provider was used to produce this configuration.`,
  };
}

/**
 * Generates a discovery targeting strategy for ONE approved ICP, grounded in
 * this project's real saved business profile, growth analysis, tracked
 * competitors and the ICP's own saved fields. Never throws — every failure
 * mode resolves to an honest deterministic fallback so Prospect Discovery is
 * never blocked on AI availability. Not persisted here — see
 * routes/discoveryAutomation.ts's strategy endpoints.
 */
export async function generateDiscoveryStrategy(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  icp: DiscoveryTargetIcp,
): Promise<DiscoveryStrategyGenerationResult> {
  const context = await gatherDiscoveryStrategyContext(tenantDb, tenantId, projectId, icp);
  const contextSummary = summarizeDiscoveryStrategyContext(context);
  const icpForRecommendations: IcpForRecommendations = {
    name: icp.name,
    firmographics: icp.firmographics as IcpForRecommendations["firmographics"],
  };
  const deterministic = buildDeterministicStrategy(context, icpForRecommendations);

  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "not_configured",
      source: "deterministic_fallback",
      fields: deterministic,
      providerName: null,
      message: "No LLM provider is configured, so this discovery strategy was generated from the approved ICP's saved data rather than AI.",
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "budget_exceeded",
      source: "deterministic_fallback",
      fields: deterministic,
      providerName: provider.name,
      message: "This tenant's monthly LLM token budget has been reached, so this discovery strategy was generated from the approved ICP's saved data rather than AI.",
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }

  const prompt = `Here is the real, saved business and ICP information for this project:\n\n${contextSummary}\n\nGenerate the discovery strategy JSON object now, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt();

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, MAX_OUTPUT_TOKENS);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;
    if (!attempt.fields && attempt.parseError) {
      const correctivePrompt = `${prompt}\n\nYour previous response could not be parsed: ${attempt.parseError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON object — nothing else.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, MAX_OUTPUT_TOKENS);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "discovery_strategy_generation", icpProfileId: icp.id },
    );
    const usage = totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.fields) {
      logger.warn({ tenantId, projectId, icpProfileId: icp.id, parseError: attempt.parseError }, "discoveryStrategyGenerator: LLM output failed validation after retry");
      return {
        status: "error",
        source: "deterministic_fallback",
        fields: deterministic,
        providerName: provider.name,
        message: "The AI provider's response could not be parsed after a retry, so this discovery strategy was generated from the approved ICP's saved data instead.",
        modelUsed: attempt.model ?? null,
        usage,
        contextSummary,
      };
    }

    return {
      status: "ok",
      source: "ai_generated",
      fields: attempt.fields,
      providerName: provider.name,
      message: null,
      modelUsed: attempt.model ?? null,
      usage,
      contextSummary,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId, icpProfileId: icp.id }, "discoveryStrategyGenerator: LLM discovery strategy generation failed");
    return {
      status: "error",
      source: "deterministic_fallback",
      fields: deterministic,
      providerName: provider.name,
      message: "The AI provider request failed, so this discovery strategy was generated from the approved ICP's saved data instead.",
      modelUsed: null,
      usage: null,
      contextSummary,
    };
  }
}
