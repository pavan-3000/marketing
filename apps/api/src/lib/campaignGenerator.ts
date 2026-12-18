import type pg from "pg";
import { z } from "zod";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";
import type { CampaignIntelligence } from "./campaignIntelligence.js";

/**
 * campaignGenerator.ts — "AI Campaign Generator" Phase 3. Turns a gathered
 * CampaignIntelligence summary into EXACTLY the caller-requested number
 * (1-3) of structured campaign proposals, via ONE call to the one existing
 * LLM provider abstraction (llmProvider.ts) — no second LLM client, and
 * never one call per proposal (structured JSON array output asks for the
 * whole batch at once; maxTokens scales with the requested quantity rather
 * than a flat worst-case ceiling). Pattern mirrors seoContentSuggestions.ts's
 * honest
 * not_configured/budget_exceeded/error status convention, and borrows the
 * "ask for ONLY JSON matching this shape, zod-validate, retry once on a
 * parse/validation failure" discipline already used by
 * agentPlatform/core/agentRunner.ts's completeAndValidate — reimplemented
 * narrowly here (not imported) because agentRunner.ts is wired to the
 * separate tool-calling "agent platform" subsystem (agent_runs, tool
 * evidence gathering), which this plain one-shot generation has no need
 * for.
 */

export const CAMPAIGN_TYPES = [
  "email_marketing",
  "social_media",
  "seo_content",
  "lead_generation",
  "competitor_alternative",
  "product_launch",
  "customer_reactivation",
  "event",
  "partnership",
  "retargeting",
] as const;

const campaignProposalSchema = z.object({
  campaignName: z.string().min(1).max(200),
  campaignType: z.enum(CAMPAIGN_TYPES),
  primaryObjective: z.string().min(1).max(1000),
  targetIcp: z.string().max(500).nullable(),
  targetAudience: z.string().min(1).max(2000),
  customerProblem: z.string().min(1).max(2000),
  proposedSolution: z.string().min(1).max(2000),
  valueProposition: z.string().min(1).max(1000),
  competitiveDifferentiation: z.string().max(2000).nullable(),
  competitorEvidence: z.array(z.string().max(500)).max(10),
  recommendedChannels: z.array(z.string().max(100)).min(1).max(10),
  messagingAngle: z.string().min(1).max(1000),
  contentIdeas: z.array(z.string().max(500)).max(10),
  cta: z.string().min(1).max(300),
  landingPageRecommendation: z.string().max(1000).nullable(),
  leadMagnetRecommendation: z.string().max(1000).nullable(),
  recommendedTimeline: z.string().max(500).nullable(),
  suggestedBudget: z.string().max(300).nullable(),
  successMetrics: z.array(z.string().max(300)).min(1).max(10),
  risksAndAssumptions: z.array(z.string().max(500)).max(10),
  whyRecommended: z.string().min(1).max(1000),
  dataSourcesUsed: z.array(z.string().max(200)).max(15),
  confidence: z.enum(["low", "medium", "high"]),
});

export type CampaignProposal = z.infer<typeof campaignProposalSchema>;

/** Minimum 1, maximum 3 — the only quantities the UI ever offers (see CampaignsPage.tsx's quantity selector). */
export const MIN_CAMPAIGN_QUANTITY = 1;
export const MAX_CAMPAIGN_QUANTITY = 3;

function clampQuantity(quantity: number): number {
  if (!Number.isFinite(quantity)) return MIN_CAMPAIGN_QUANTITY;
  return Math.min(MAX_CAMPAIGN_QUANTITY, Math.max(MIN_CAMPAIGN_QUANTITY, Math.round(quantity)));
}

/** Validates AT MOST `quantity` proposals — never a fixed 3-5, so the model's own output is never silently padded/truncated to a number the UI didn't ask for. */
function proposalsArraySchemaFor(quantity: number) {
  return z.array(campaignProposalSchema).min(1).max(quantity);
}

export type CampaignGenerationStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface CampaignGenerationResult {
  status: CampaignGenerationStatus;
  proposals: CampaignProposal[] | null;
  providerName: string | null;
  /** The honest, human-readable reason generation produced nothing on a non-"ok" status. Never shown as if it were a proposal. */
  message: string | null;
  /** The quantity (1-3) the caller actually asked for. */
  requestedQuantity: number;
  /** The real count returned on status "ok" (0 otherwise) — may be LESS than requestedQuantity if the provider honestly returned fewer; never padded up. */
  actualQuantity: number;
  /** The real model id the provider reported it ran, from real response metadata — null when generation never reached a successful provider response. */
  modelUsed: string | null;
  /** Real token usage the provider actually reported for this generation (both corrective-retry attempts summed, if a retry happened). Null — never a guess — when the provider reported no usage at all (e.g. it errored before producing one, or budget/not-configured short-circuited before any call was made). */
  usage: { inputTokens: number; outputTokens: number } | null;
}

function summarizeIntelligence(intelligence: CampaignIntelligence): string {
  const lines: string[] = [];

  lines.push("=== BUSINESS PROFILE (fact, from the customer's own saved profile) ===");
  if (intelligence.profile) {
    lines.push(`Company: ${intelligence.profile.companyName ?? "unknown"}`);
    lines.push(`Industry: ${intelligence.profile.industry ?? "unknown"}`);
    lines.push(`Website: ${intelligence.profile.websiteUrl ?? "unknown"}`);
    lines.push(`Value proposition: ${intelligence.profile.valueProposition ?? "not recorded"}`);
    if (intelligence.profile.targetMarkets.length > 0) {
      lines.push(`Target markets: ${intelligence.profile.targetMarkets.join(", ")}`);
    }
  } else {
    lines.push("Not available — no business profile has been saved for this project yet.");
  }

  lines.push("\n=== WEBSITE ANALYSIS (fact, from a real crawl of the customer's own site) ===");
  if (intelligence.websiteAnalysis) {
    lines.push(`Domain: ${intelligence.websiteAnalysis.domain ?? "unknown"}`);
    if (intelligence.websiteAnalysis.productsServices.length > 0) {
      lines.push(`Products/services detected: ${intelligence.websiteAnalysis.productsServices.join(", ")}`);
    }
    if (intelligence.websiteAnalysis.valuePropositions.length > 0) {
      lines.push(`Value propositions found on-site: ${intelligence.websiteAnalysis.valuePropositions.join(" | ")}`);
    }
    if (intelligence.websiteAnalysis.targetAudienceSignals.length > 0) {
      lines.push(`Target audience signals: ${intelligence.websiteAnalysis.targetAudienceSignals.join(", ")}`);
    }
  } else {
    lines.push("Not available — no website analysis has been run for this project yet.");
  }

  lines.push("\n=== ACCEPTED ICP PROFILES (fact) ===");
  if (intelligence.icpProfiles.length > 0) {
    for (const icp of intelligence.icpProfiles) {
      lines.push(
        `- "${icp.name}"${icp.isPrimary ? " (primary)" : ""}: segment=${icp.segment ?? "n/a"}; pain points=${icp.painPoints.join("; ") || "none recorded"}; channels=${icp.channels.join(", ") || "none recorded"}`,
      );
    }
  } else {
    lines.push("Not available — no ICP profile exists for this project yet.");
  }

  lines.push("\n=== TRACKED COMPETITORS (fact, from real crawled snapshots — this is the ONLY competitor evidence you may cite) ===");
  if (intelligence.competitors.items.length > 0) {
    for (const c of intelligence.competitors.items) {
      lines.push(
        `- ${c.name} (${c.domain}): analyzed=${c.analyzed}; top terms=${c.topKeywords.join(", ") || "none"}; ${c.recentChangeCount} change(s) in last 30 days; pricing sentences found on their site=${c.pricingSignals.length > 0 ? c.pricingSignals.join(" | ") : "none found"}`,
      );
    }
    if (intelligence.keywordOpportunities.topTerms.length > 0) {
      lines.push(`Keyword opportunity terms (competitors use, this project's own site doesn't): ${intelligence.keywordOpportunities.topTerms.join(", ")}`);
    }
  } else {
    lines.push("Not available — no competitors are tracked for this project yet. Do not invent competitor names, pricing, or positioning.");
  }

  lines.push("\n=== PROSPECT / LEAD DATA (fact) ===");
  lines.push(
    `${intelligence.prospects.totalLeads} total lead(s), ${intelligence.prospects.scoredLeads} scored, ` +
      `average score ${intelligence.prospects.avgLeadScore ?? "n/a"}, ${intelligence.prospects.highScoringLeadCount} scoring >= 70. ` +
      `${intelligence.prospects.discoveredOrganizationCount} discovered organization(s) not yet promoted to leads.`,
  );

  lines.push("\n=== HISTORICAL CAMPAIGN PERFORMANCE (fact) ===");
  if (intelligence.historicalCampaigns.totalCampaigns > 0) {
    lines.push(`${intelligence.historicalCampaigns.totalCampaigns} past campaign(s): ${JSON.stringify(intelligence.historicalCampaigns.byStatus)}`);
    for (const c of intelligence.historicalCampaigns.recent.slice(0, 5)) {
      lines.push(`- "${c.name}" (${c.status}): ${c.memberCount} member(s), ${c.replyCount} reply/replies, ${c.bouncedCount} bounced`);
    }
    if (intelligence.historicalCampaigns.totalRevenueWon !== null) {
      lines.push(`Total revenue from won deals: $${intelligence.historicalCampaigns.totalRevenueWon}, ${intelligence.historicalCampaigns.totalDealsWon} deal(s) won.`);
    }
  } else {
    lines.push("Not available — no past campaigns exist for this project yet.");
  }

  return lines.join("\n");
}

function buildSystemPrompt(quantity: number): string {
  return `You are a B2B marketing strategist generating campaign proposals for a small business using the DevLauch platform.

CRITICAL RULES (violating any of these makes your output unusable):
1. Output ONLY a JSON array of EXACTLY ${quantity} campaign proposal object${quantity === 1 ? "" : "s"} — not fewer, not more, unless you genuinely cannot responsibly produce ${quantity} distinct, non-redundant proposals from the data given (in that case, return as many as you can honestly support and explain the shortfall in whyRecommended). No markdown fences, no prose before or after, no explanation — just the raw JSON array.
2. Every object must match this exact shape (all fields required unless marked nullable): campaignName (string), campaignType (one of: ${CAMPAIGN_TYPES.join(", ")}), primaryObjective (string), targetIcp (string or null), targetAudience (string), customerProblem (string), proposedSolution (string), valueProposition (string), competitiveDifferentiation (string or null), competitorEvidence (string array, empty if none), recommendedChannels (string array, at least one), messagingAngle (string), contentIdeas (string array), cta (string), landingPageRecommendation (string or null), leadMagnetRecommendation (string or null), recommendedTimeline (string or null), suggestedBudget (string or null — ONLY fill this in if the provided data includes real historical spend/revenue figures to base a number on; otherwise null), successMetrics (string array, at least one), risksAndAssumptions (string array), whyRecommended (string), dataSourcesUsed (string array naming which of the provided sections you actually used, e.g. "website analysis", "tracked competitors"), confidence ("low"|"medium"|"high" — "high" only when you have business profile + website analysis + ICP + competitor data all available; "low" when most sections said "Not available").
3. NEVER invent competitor pricing, customer counts, market share, or performance predictions that are not explicitly given to you in the data below. If competitor data says "Not available", say so in competitorEvidence as an empty array and do not name any competitor.
4. Every claim must be traceable to a section above marked "fact" or be clearly your own reasoning (put speculative reasoning in whyRecommended/risksAndAssumptions, not presented as fact).
5. If a data section says "Not available", build the proposal from what IS available and say so honestly in whyRecommended (e.g. "based on your business profile alone, since no competitor data exists yet").`;
}

/**
 * Strips a possible markdown code fence the model may add despite
 * instructions (same defensive strip as seoContentSuggestions.ts), then
 * tries to locate a JSON array if the model added any stray text around it.
 */
function extractJsonArrayText(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end !== -1 && end > start) {
    return text.slice(start, end + 1);
  }
  return text;
}

async function attemptGeneration(
  prompt: string,
  systemPrompt: string,
  quantity: number,
  maxTokens: number,
): Promise<{
  proposals: CampaignProposal[] | null;
  rawText: string;
  parseError: string | null;
  inputTokens: number;
  outputTokens: number;
  model?: string;
}> {
  const provider = getLlmProvider();
  const result = await provider.complete(prompt, { maxTokens, temperature: 0.6, systemPrompt });
  const jsonText = extractJsonArrayText(result.text);
  let candidate: unknown;
  try {
    candidate = JSON.parse(jsonText);
  } catch (err) {
    return {
      proposals: null,
      rawText: result.text,
      parseError: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  const parsed = proposalsArraySchemaFor(quantity).safeParse(candidate);
  if (!parsed.success) {
    return {
      proposals: null,
      rawText: result.text,
      parseError: parsed.error.message,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      model: result.model,
    };
  }
  return {
    proposals: parsed.data,
    rawText: result.text,
    parseError: null,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    model: result.model,
  };
}

/**
 * Per-proposal output-token budget. Each proposal has ~20 fields, several of
 * them short string arrays — ~900 tokens/proposal comfortably covers that
 * shape (confirmed against the real field list in campaignProposalSchema
 * above) without padding every request to a flat worst-case ceiling
 * regardless of how many proposals were actually requested.
 */
const BASE_OUTPUT_TOKENS = 500;
const TOKENS_PER_PROPOSAL = 900;

function maxTokensFor(quantity: number): number {
  return BASE_OUTPUT_TOKENS + quantity * TOKENS_PER_PROPOSAL;
}

/**
 * Generates EXACTLY `quantity` (1-3) structured campaign proposals from real
 * gathered intelligence, in ONE LLM call (plus at most one corrective retry
 * if the first response fails to parse/validate — never one call per
 * proposal). Never throws — every failure mode (not configured, budget
 * exceeded, network/API/parse error after one retry) resolves to an honest
 * non-"ok" status so callers never fabricate a proposal list. If the
 * provider honestly returns fewer than `quantity` proposals, that is
 * reported truthfully via `actualQuantity`/`message` rather than silently
 * claimed as a full match.
 */
export async function generateCampaignProposals(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  intelligence: CampaignIntelligence,
  quantity: number = MIN_CAMPAIGN_QUANTITY,
): Promise<CampaignGenerationResult> {
  const requestedQuantity = clampQuantity(quantity);
  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return {
      status: "not_configured",
      proposals: null,
      providerName: null,
      message: "No LLM provider is configured, so AI campaign generation is unavailable. Use manual campaign creation instead.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
    };
  }

  if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
    return {
      status: "budget_exceeded",
      proposals: null,
      providerName: provider.name,
      message: "This tenant's monthly LLM token budget has been reached. AI campaign generation is paused until next month, or use manual creation.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
    };
  }

  const intelligenceSummary = summarizeIntelligence(intelligence);
  const prompt = `Here is the real, gathered business intelligence for this project:\n\n${intelligenceSummary}\n\nGenerate EXACTLY ${requestedQuantity} distinct campaign proposal${requestedQuantity === 1 ? "" : "s"} now, as a JSON array, following every rule in your system prompt exactly.`;
  const systemPrompt = buildSystemPrompt(requestedQuantity);
  const maxTokens = maxTokensFor(requestedQuantity);

  try {
    let attempt = await attemptGeneration(prompt, systemPrompt, requestedQuantity, maxTokens);
    let totalInputTokens = attempt.inputTokens;
    let totalOutputTokens = attempt.outputTokens;
    if (!attempt.proposals && attempt.parseError) {
      // One corrective retry, same discipline as agentRunner.ts's
      // completeAndValidate — tell the model exactly what was wrong with
      // its own prior output rather than silently giving up.
      const correctivePrompt = `${prompt}\n\nYour previous response could not be parsed: ${attempt.parseError}\nYour previous response was:\n${attempt.rawText}\n\nRespond again with ONLY the corrected, valid JSON array of EXACTLY ${requestedQuantity} proposal${requestedQuantity === 1 ? "" : "s"} — nothing else.`;
      attempt = await attemptGeneration(correctivePrompt, systemPrompt, requestedQuantity, maxTokens);
      totalInputTokens += attempt.inputTokens;
      totalOutputTokens += attempt.outputTokens;
    }

    // Real token counts only, from the actual completion(s) made above —
    // recorded regardless of whether parsing ultimately succeeded, since
    // the tokens were genuinely spent either way (same convention as
    // seoContentSuggestions.ts recording usage before checking the result).
    await recordLlmUsage(
      tenantDb,
      tenantId,
      projectId,
      { text: "", inputTokens: totalInputTokens, outputTokens: totalOutputTokens },
      { feature: "campaign_generation", requestedQuantity },
    );
    // Never a guessed/fabricated number: "unavailable" (null) only when the
    // provider reported literally nothing for either count.
    const usage = totalInputTokens > 0 || totalOutputTokens > 0 ? { inputTokens: totalInputTokens, outputTokens: totalOutputTokens } : null;

    if (!attempt.proposals) {
      logger.warn({ tenantId, projectId, parseError: attempt.parseError }, "campaignGenerator: LLM output failed validation after retry");
      return {
        status: "error",
        proposals: null,
        providerName: provider.name,
        message: "The AI provider's response could not be parsed into valid campaign proposals after a retry. Try again, or use manual creation.",
        requestedQuantity,
        actualQuantity: 0,
        modelUsed: attempt.model ?? null,
        usage,
      };
    }

    const actualQuantity = attempt.proposals.length;
    const shortfallMessage =
      actualQuantity < requestedQuantity
        ? `You asked for ${requestedQuantity} campaign proposal${requestedQuantity === 1 ? "" : "s"}; the AI provider only returned ${actualQuantity} it could honestly support from the available data.`
        : null;

    return {
      status: "ok",
      proposals: attempt.proposals,
      providerName: provider.name,
      message: shortfallMessage,
      requestedQuantity,
      actualQuantity,
      modelUsed: attempt.model ?? null,
      usage,
    };
  } catch (err) {
    logger.warn({ err, tenantId, projectId }, "campaignGenerator: LLM campaign generation failed");
    return {
      status: "error",
      proposals: null,
      providerName: provider.name,
      message: "AI campaign generation failed unexpectedly. Try again, or use manual creation.",
      requestedQuantity,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
    };
  }
}

/** Maps a proposal's first recommended channel to this app's existing CampaignChannel enum, for list-view compatibility. Defaults to 'other' for anything not already a known channel. */
export function mapToExistingChannel(recommendedChannels: string[]): "email" | "social" | "content" | "event" | "other" {
  const first = (recommendedChannels[0] ?? "").toLowerCase();
  if (first.includes("email")) return "email";
  if (first.includes("social")) return "social";
  if (first.includes("content") || first.includes("seo") || first.includes("blog")) return "content";
  if (first.includes("event")) return "event";
  return "other";
}
