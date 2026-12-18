/**
 * seoContentSuggestions.ts — master-spec Stage 2 gap fill ("AI actions:
 * Generate improved page titles/descriptions").
 *
 * Nothing in apps/api/src/routes/seo.ts, conversionOptimization.ts, or
 * landingPages.ts ever called apps/api/src/lib/llmProvider.ts before this
 * file — the real technical SEO audit (siteAudit.ts) only *detects*
 * missing/too-long titles and meta descriptions (seo_audit_issues rows); it
 * never suggested replacement copy. This module is strictly additive: it
 * generates ONE suggested replacement string for ONE already-detected
 * seo_audit_issues row, using the exact same "deterministic-first-by-
 * necessity, LLM strictly additive, opt-in per call, budget-enforced,
 * honest not_configured/budget_exceeded/error fallback" convention as
 * contentGeneration.ts's enhanceBlogBodyWithLlm — there is no deterministic
 * fallback text here (unlike the blog case) because a fabricated
 * rule-based title would be worse than honestly saying no suggestion is
 * available; callers must check `status` and show an honest not-available
 * state (never invent a title) when it isn't "ok".
 *
 * Review/approval: generating a suggestion never writes or publishes
 * anything to the customer's site — this codebase has no CMS/publish
 * integration for a customer's own pages. The suggestion is persisted as
 * `status: 'pending'` in seo_content_suggestions and only moves to
 * 'accepted'/'dismissed' via an explicit human call (routes/seo.ts), the
 * same accept/dismiss shape already established for growth_recommendations
 * (see routes/growthAnalyzer.ts's accept-icp). "Accepted" here means "a
 * human reviewed and approved this copy" — never "published."
 */

import type pg from "pg";
import { getLlmProvider } from "./llmProvider.js";
import { isLlmBudgetExceeded, recordLlmUsage } from "./llmBudget.js";
import { logger } from "./logger.js";

export type SuggestionType = "page_title" | "meta_description";

export type SeoSuggestionStatus = "ok" | "not_configured" | "budget_exceeded" | "error";

export interface SeoSuggestionResult {
  status: SeoSuggestionStatus;
  /** The real, LLM-generated replacement text, or `null` for every non-"ok" status. Never a fabricated/placeholder string. */
  suggestedText: string | null;
  providerName: string | null;
}

const MAX_TITLE_CHARS = 60;
const MAX_META_CHARS = 155;

function buildPrompt(args: {
  suggestionType: SuggestionType;
  url: string;
  issueDetail: string;
  companyName: string | null;
  valueProposition: string | null;
}): { prompt: string; systemPrompt: string } {
  const context = [
    `Page URL: ${args.url}`,
    `Detected issue: ${args.issueDetail}`,
    args.companyName ? `Company name: ${args.companyName}` : null,
    args.valueProposition ? `Known value proposition: ${args.valueProposition}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  if (args.suggestionType === "page_title") {
    return {
      systemPrompt:
        "You are an SEO copywriter. Output ONLY the replacement <title> text itself — no quotes, no explanation, no markdown, nothing else. " +
        `Keep it at or under ${MAX_TITLE_CHARS} characters. Never invent facts, numbers, prices, or claims about the business beyond what you are given.`,
      prompt: `Write one improved, concise page title for this page.\n\n${context}`,
    };
  }
  return {
    systemPrompt:
      "You are an SEO copywriter. Output ONLY the replacement meta description text itself — no quotes, no explanation, no markdown, nothing else. " +
      `Keep it at or under ${MAX_META_CHARS} characters. Never invent facts, numbers, prices, or claims about the business beyond what you are given.`,
    prompt: `Write one improved meta description for this page that accurately reflects it.\n\n${context}`,
  };
}

/**
 * Asks a real, configured LLM to generate one replacement page title or
 * meta description for one seo_audit_issues finding. Never throws —
 * every failure mode (not configured, budget exceeded, network/API error,
 * empty response) resolves to `{ status: <reason>, suggestedText: null }`
 * so callers always have an honest, non-fabricated outcome to show.
 */
export async function generateSeoContentSuggestion(
  tenantDb: pg.PoolClient,
  tenantId: string,
  projectId: string,
  args: {
    suggestionType: SuggestionType;
    url: string;
    issueDetail: string;
    companyName: string | null;
    valueProposition: string | null;
  },
): Promise<SeoSuggestionResult> {
  const provider = getLlmProvider();
  if (!provider.isConfigured) {
    return { status: "not_configured", suggestedText: null, providerName: null };
  }

  try {
    if (await isLlmBudgetExceeded(tenantDb, tenantId)) {
      return { status: "budget_exceeded", suggestedText: null, providerName: provider.name };
    }

    const { prompt, systemPrompt } = buildPrompt(args);
    const result = await provider.complete(prompt, {
      maxTokens: 200,
      temperature: 0.4,
      systemPrompt,
    });
    await recordLlmUsage(tenantDb, tenantId, projectId, result, {
      feature: "seo_content_suggestion",
      suggestionType: args.suggestionType,
    });

    // Strip a wrapping quote pair if the model added one despite instructions, but never fabricate content beyond what it returned.
    const text = result.text.trim().replace(/^["']|["']$/g, "").trim();
    return text.length > 0
      ? { status: "ok", suggestedText: text, providerName: provider.name }
      : { status: "error", suggestedText: null, providerName: provider.name };
  } catch (err) {
    logger.warn(
      { err, tenantId, projectId, suggestionType: args.suggestionType },
      "seoContentSuggestions: LLM suggestion generation failed",
    );
    return { status: "error", suggestedText: null, providerName: provider.name };
  }
}

/** Maps an seo_audit_issues.issue_type to the suggestion_type it supports, or null when that issue type has no content-suggestion counterpart. */
export function suggestionTypeForIssueType(issueType: string): SuggestionType | null {
  switch (issueType) {
    case "missing_title":
    case "title_too_long":
      return "page_title";
    case "missing_meta_description":
    case "meta_description_too_long":
      return "meta_description";
    default:
      return null;
  }
}
