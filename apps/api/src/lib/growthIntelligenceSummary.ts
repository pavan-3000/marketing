import type { PoolClient } from "pg";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";

/**
 * Growth Intelligence Report's executive summary: a short (3-5 sentence)
 * narrative synthesizing the REAL facts routes/growthIntelligenceReport.ts
 * has already assembled from existing tables — never a second source of
 * truth, never an invented number. Same two-tier honesty convention as
 * onboarding.ts's GET /ai-recommendations: try the real configured LLM
 * provider first, and on ANY failure (no credentials configured, a
 * provider HTTP/network/timeout error, or an empty/unusable completion),
 * fall back to a deterministic, plain-string-interpolated summary built
 * directly from the same facts — the exact style growthAnalyzer.ts's own
 * buildGrowthPlanSummary uses (plain template sentences over real counts,
 * never a generated narrative). This function is a backstop: it must never
 * throw, so GET .../growth-intelligence-report always gets a usable
 * summary object back one way or the other.
 */

export interface GrowthIntelligenceFacts {
  domain: string | null;
  analysisCount: number;
  pagesCrawled: number;
  productsServicesCount: number;
  valuePropositionsCount: number;
  targetAudienceSignalsCount: number;
  recommendedIcpIndustries: string[];
  recommendedIcpSegments: string[];
  pendingIcpRecommendations: number;
  acceptedIcpProfiles: number;
  competitorsTracked: number;
  keywordOpportunitiesCount: number;
  conversionOpportunitiesCount: number;
  highSeverityConversionOpportunities: number;
  seoHighSeverityIssues: number;
  recommendedActionsCount: number;
}

export interface GrowthIntelligenceSummary {
  text: string;
  source: "ai_generated" | "deterministic_fallback";
}

/**
 * Deterministic, templated fallback — same style as growthAnalyzer.ts's
 * buildGrowthPlanSummary: plain sentences over real counts only, honestly
 * saying "none yet" rather than fabricating content when a project has no
 * data at all.
 */
export function buildDeterministicSummary(facts: GrowthIntelligenceFacts): string {
  const parts: string[] = [];

  if (facts.analysisCount === 0) {
    parts.push(
      `No website growth analysis has been run for this project yet — crawl the website from Growth Journey to populate this report.`,
    );
  } else {
    parts.push(
      `${facts.domain ?? "This project's website"} has been analyzed ${facts.analysisCount} time(s), covering ${facts.pagesCrawled} crawled page(s).`,
    );
    parts.push(
      facts.productsServicesCount > 0 || facts.valuePropositionsCount > 0
        ? `${facts.productsServicesCount} product/service term(s) and ${facts.valuePropositionsCount} value-proposition statement(s) were extracted from the site's own copy.`
        : `No products/services or value-proposition language was extracted from the site's own copy.`,
    );
  }

  if (facts.recommendedIcpIndustries.length > 0 || facts.recommendedIcpSegments.length > 0) {
    parts.push(
      `The suggested ICP points toward ${facts.recommendedIcpIndustries.join(", ") || "no specific industry"}` +
        `${facts.recommendedIcpSegments.length > 0 ? ` (${facts.recommendedIcpSegments.join(", ")} segment(s))` : ""}, with ${facts.pendingIcpRecommendations} suggestion(s) still awaiting review and ${facts.acceptedIcpProfiles} accepted ICP profile(s) on file.`,
    );
  } else if (facts.acceptedIcpProfiles > 0) {
    parts.push(`${facts.acceptedIcpProfiles} ICP profile(s) are on file for this project.`);
  } else {
    parts.push(`No ICP has been suggested or accepted for this project yet.`);
  }

  parts.push(
    facts.competitorsTracked > 0
      ? `${facts.competitorsTracked} competitor(s) are being tracked, surfacing ${facts.keywordOpportunitiesCount} keyword opportunity/opportunities this site doesn't yet cover.`
      : `No competitors are tracked yet, so no keyword-gap comparison is available.`,
  );

  parts.push(
    facts.conversionOpportunitiesCount > 0
      ? `${facts.conversionOpportunitiesCount} technical conversion issue(s) were found (${facts.highSeverityConversionOpportunities} high severity), and the latest SEO audit has ${facts.seoHighSeverityIssues} unresolved high-severity issue(s).`
      : `No technical conversion-blocking issues were found by the most recent audit.`,
  );

  parts.push(
    facts.recommendedActionsCount > 0
      ? `${facts.recommendedActionsCount} open recommendation(s) are waiting for review in the Growth Command Center.`
      : `No open recommendations are currently waiting for review.`,
  );

  return parts.join(" ");
}

function factsToPromptContext(facts: GrowthIntelligenceFacts): string {
  return [
    `Domain: ${facts.domain ?? "not provided"}`,
    `Growth analyses run: ${facts.analysisCount}`,
    `Pages crawled (most recent analysis): ${facts.pagesCrawled}`,
    `Products/services terms extracted: ${facts.productsServicesCount}`,
    `Value-proposition statements extracted: ${facts.valuePropositionsCount}`,
    `Target-audience signals extracted: ${facts.targetAudienceSignalsCount}`,
    `Recommended ICP industries: ${facts.recommendedIcpIndustries.join(", ") || "none"}`,
    `Recommended ICP segments: ${facts.recommendedIcpSegments.join(", ") || "none"}`,
    `Pending ICP recommendations awaiting review: ${facts.pendingIcpRecommendations}`,
    `Accepted ICP profiles on file: ${facts.acceptedIcpProfiles}`,
    `Competitors tracked: ${facts.competitorsTracked}`,
    `Keyword opportunities vs. tracked competitors: ${facts.keywordOpportunitiesCount}`,
    `Technical conversion-opportunity issues found: ${facts.conversionOpportunitiesCount} (${facts.highSeverityConversionOpportunities} high severity)`,
    `Unresolved high-severity SEO issues (latest audit): ${facts.seoHighSeverityIssues}`,
    `Open growth recommendations awaiting review: ${facts.recommendedActionsCount}`,
  ].join("\n");
}

export async function generateExecutiveSummary(
  facts: GrowthIntelligenceFacts,
  budget?: { tenantDb: PoolClient; tenantId: string; projectId: string },
): Promise<GrowthIntelligenceSummary> {
  // No website analysis has ever been run for this project — there is
  // nothing real yet to synthesize. Never spend an LLM call narrating the
  // absence of data (Growth Journey Stage 2 spec: "do not display an
  // AI-generated executive summary that merely repeats missing-data
  // information" / "if a real analysis has not completed, do not label the
  // page AI-generated"). buildDeterministicSummary's own analysisCount===0
  // branch already says this plainly — just return it directly, tagged
  // honestly as deterministic, with no provider round-trip at all.
  if (facts.analysisCount === 0) {
    return { text: buildDeterministicSummary(facts), source: "deterministic_fallback" };
  }
  try {
    const provider = getLlmProvider();
    if (!provider.isConfigured) {
      return { text: buildDeterministicSummary(facts), source: "deterministic_fallback" };
    }
    if (budget && (await isLlmBudgetExceeded(budget.tenantDb, budget.tenantId))) {
      return { text: buildDeterministicSummary(facts), source: "deterministic_fallback" };
    }

    const context = factsToPromptContext(facts);
    const prompt = `You are a B2B growth strategist. Based ONLY on the real facts below, write a 3-5 sentence executive summary of this project's current growth intelligence standing. Never invent a fact, number, or name that is not present below — if a section has no data, say so plainly instead of guessing.

Facts:
${context}

Respond with plain prose only (no markdown headings, no bullet points, no JSON).`;

    const completion = await provider.complete(prompt, {
      maxTokens: 500,
      systemPrompt: "Respond with a short plain-prose executive summary only. No markdown, no JSON, no preamble.",
    });
    if (budget) {
      await recordLlmUsage(budget.tenantDb, budget.tenantId, budget.projectId, completion, { feature: "growth_intelligence_summary" });
    }

    const text = completion.text.trim();
    if (!text) {
      return { text: buildDeterministicSummary(facts), source: "deterministic_fallback" };
    }
    return { text, source: "ai_generated" };
  } catch (err) {
    logger.error({ err }, "growth intelligence executive summary: LLM provider call failed, falling back to deterministic summary");
    return { text: buildDeterministicSummary(facts), source: "deterministic_fallback" };
  }
}
