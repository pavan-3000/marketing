import {
  getCompetitorSearchProviders,
  type NormalizedSearchResult,
  type SearchAttempt,
  type SearchProviderManager,
} from "./searchProviderManager.js";

/**
 * Buying Intent Intelligence (spec Phase 4 — "a major differentiator").
 *
 * Previously entirely absent from this codebase: a grep across
 * apps/api/src, apps/dashboard/src and packages/db/migrations for
 * "buying.intent"/"buyingIntent"/"buying_intent"/"procurement"/"RFP" found
 * zero hits before this file. This is new, real search-and-classify logic,
 * not a rename of an existing feature.
 *
 * Deliberately reuses the EXISTING `searchProviderManager.ts` abstraction
 * (Tavily/SearXNG/Exa/SerpAPI, already built for competitor auto-discovery)
 * rather than a parallel HTTP client — `getCompetitorSearchProviders()`'s
 * resolver logic is generic (env-driven provider chain, nothing competitor-
 * specific about it), so it is reused directly here.
 *
 * Honesty contract (same convention as competitorDiscoveryProvider.ts /
 * decisionMakerProvider.ts):
 *   - When no search provider is configured at all, this returns
 *     `{ configured: false }` with an honest explanation — never a
 *     fabricated signal.
 *   - A signal is only ever built from a REAL search-result title/snippet —
 *     the evidence excerpt stored for a signal is always a verbatim
 *     substring of what the provider actually returned.
 *   - Classification (strong/moderate/weak/unverified) is a deterministic,
 *     keyword-evidence-based rubric — explicitly NOT an LLM call, same
 *     honesty convention as classifyReply.ts/classifyObjection.ts. A
 *     result is only ever classified above "unverified" when an explicit
 *     evidence phrase for that category was actually matched in its
 *     title/snippet text; there is no "default to moderate" fallback.
 *   - This module NEVER claims a named person is interested — every signal
 *     is company/organization-level only (DecisionMakerCandidate-level
 *     claims belong to decisionMakerProvider.ts, not here).
 *   - A signal is never auto-linked to a `discovered_organizations` row by
 *     fuzzy name matching; the caller (route) only sets `organizationId`
 *     when the scan was run scoped to one specific tracked company.
 */

export class BuyingIntentNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuyingIntentNotConfiguredError";
  }
}

export type BuyingIntentCategory =
  | "vendor_recommendation_request"
  | "product_comparison"
  | "operational_problem_discussion"
  | "rfp_procurement"
  | "tech_migration_announcement"
  | "hiring_signal"
  | "company_announcement"
  | "industry_news";

export type IntentClassification = "strong" | "moderate" | "weak" | "unverified";

export interface BuyingIntentScanInput {
  /** Scopes the scan to signals mentioning one specific company. When omitted, the scan is a general ICP-wide search (results are not tied to any one company). */
  companyName?: string | null;
  /** e.g. "SaaS", "manufacturing", "professional services" — used to narrow queries, never fabricated when absent. */
  industry?: string | null;
  /** e.g. "CRM software", "help desk software" — the product/service category being sold, used to build vendor-seeking/comparison/RFP queries. */
  productCategory?: string | null;
  /** Extra free-text keywords (e.g. operational pain points, job titles for hiring signals) the caller wants folded into query generation. */
  keywords?: string[];
  /** Which categories to search — defaults to ALL_CATEGORIES when omitted. */
  categories?: BuyingIntentCategory[];
}

export interface BuyingIntentSignalCandidate {
  category: BuyingIntentCategory;
  classification: IntentClassification;
  confidenceScore: number;
  sourceUrl: string;
  sourceProvider: string;
  queryUsed: string;
  publishedAt: string | null;
  evidenceExcerpt: string;
  relevanceExplanation: string;
  matchedKeywords: string[];
  title: string;
}

export interface BuyingIntentScanResult {
  configured: boolean;
  message: string;
  queriesRun: string[];
  signals: BuyingIntentSignalCandidate[];
  providerAttempts: { query: string; category: BuyingIntentCategory; attempts: SearchAttempt[]; providerUsed: string | null }[];
}

export const ALL_CATEGORIES: BuyingIntentCategory[] = [
  "vendor_recommendation_request",
  "product_comparison",
  "operational_problem_discussion",
  "rfp_procurement",
  "tech_migration_announcement",
  "hiring_signal",
  "company_announcement",
  "industry_news",
];

// Bounded: one query per requested category, each capped at this many raw
// results — keeps provider rate limits/credits sane for a single scan,
// same spirit as competitorDiscoveryProvider.ts's MAX_QUERIES/MAX_RESULTS.
const MAX_RESULTS_PER_QUERY = 8;
const MAX_SIGNALS_RETURNED = 40;

interface QueryTemplate {
  category: BuyingIntentCategory;
  query: string;
}

/**
 * Builds one query per requested category, skipping categories whose
 * required real input isn't available (never fabricates a company/industry/
 * product-category to fill a template). `company_announcement` and
 * `hiring_signal` require a company name or keywords respectively to be
 * meaningfully scoped; the others degrade gracefully using whatever of
 * industry/productCategory/keywords is present.
 */
export function buildBuyingIntentQueries(input: BuyingIntentScanInput): QueryTemplate[] {
  const categories = input.categories && input.categories.length > 0 ? input.categories : ALL_CATEGORIES;
  const company = input.companyName?.trim() || null;
  const industry = input.industry?.trim() || null;
  const product = input.productCategory?.trim() || null;
  const keywordPhrase = (input.keywords ?? []).map((k) => k.trim()).filter(Boolean)[0] ?? null;
  const scope = company ? `"${company}"` : null;

  const queries: QueryTemplate[] = [];

  for (const category of categories) {
    switch (category) {
      case "vendor_recommendation_request": {
        if (!product) break;
        const q = scope
          ? `${scope} "looking for" OR "recommend" "${product}"`
          : industry
            ? `"looking for a" OR "can anyone recommend" "${product}" ${industry}`
            : `"looking for a" OR "can anyone recommend" "${product}"`;
        queries.push({ category, query: q });
        break;
      }
      case "product_comparison": {
        if (!product) break;
        const q = scope ? `${scope} "${product}" vs OR alternatives` : `"${product}" alternatives OR "vs" comparison ${industry ?? ""}`.trim();
        queries.push({ category, query: q });
        break;
      }
      case "operational_problem_discussion": {
        const problem = keywordPhrase ?? product;
        if (!problem) break;
        const q = scope
          ? `${scope} "struggling with" OR "challenges with" "${problem}"`
          : `"struggling with" OR "challenges with" "${problem}" ${industry ?? ""}`.trim();
        queries.push({ category, query: q });
        break;
      }
      case "rfp_procurement": {
        if (!product) break;
        const q = scope ? `${scope} "RFP" OR "request for proposal" "${product}"` : `"RFP" OR "request for proposal" "${product}" ${industry ?? ""}`.trim();
        queries.push({ category, query: q });
        break;
      }
      case "tech_migration_announcement": {
        if (!product) break;
        const q = scope ? `${scope} "migrating to" OR "switching to" "${product}"` : `"migrating to" OR "switching to" "${product}" announcement`;
        queries.push({ category, query: q });
        break;
      }
      case "hiring_signal": {
        const role = keywordPhrase;
        if (!role) break;
        const q = scope ? `${scope} hiring "${role}"` : `hiring "${role}" ${industry ?? ""}`.trim();
        queries.push({ category, query: q });
        break;
      }
      case "company_announcement": {
        if (!company) break;
        queries.push({ category, query: `${scope} announces expansion OR funding OR "new office"` });
        break;
      }
      case "industry_news": {
        if (!industry) break;
        const q = scope ? `${scope} ${industry} news` : `${industry} industry news ${product ?? ""}`.trim();
        queries.push({ category, query: q });
        break;
      }
    }
  }

  return queries;
}

// ---------------------------------------------------------------------------
// Deterministic classification — explicit evidence phrases per category.
// Never an LLM call. A result is "unverified" unless one of its category's
// own evidence phrases is actually present in the title+snippet text.
// ---------------------------------------------------------------------------

interface ClassificationRule {
  classification: IntentClassification;
  phrases: string[];
}

const CATEGORY_RULES: Record<BuyingIntentCategory, ClassificationRule> = {
  vendor_recommendation_request: {
    classification: "strong",
    phrases: ["looking for a", "can anyone recommend", "need a recommendation", "any recommendations for", "in the market for", "evaluating vendors", "need a solution"],
  },
  rfp_procurement: {
    classification: "strong",
    phrases: ["rfp", "request for proposal", "request for quote", "procurement notice", "invitation to tender", "tender notice"],
  },
  product_comparison: {
    classification: "moderate",
    phrases: ["alternatives", " vs ", "vs.", "comparison", "compared to", "switching from"],
  },
  tech_migration_announcement: {
    classification: "moderate",
    phrases: ["migrating to", "switching to", "moving to", "now using", "has adopted"],
  },
  hiring_signal: {
    classification: "weak",
    phrases: ["hiring", "we're looking to hire", "job opening", "now hiring", "join our team"],
  },
  company_announcement: {
    classification: "weak",
    phrases: ["announces", "raises funding", "new office", "expansion", "expands into", "opens new"],
  },
  operational_problem_discussion: {
    classification: "moderate",
    phrases: ["struggling with", "challenges with", "pain point", "frustrated with", "biggest challenge"],
  },
  industry_news: {
    classification: "weak",
    phrases: ["industry report", "market trend", "survey finds", "according to a new report"],
  },
};

function classifyResult(
  category: BuyingIntentCategory,
  result: NormalizedSearchResult,
): { classification: IntentClassification; matchedKeywords: string[]; explanation: string } {
  const rule = CATEGORY_RULES[category];
  const haystack = `${result.title} ${result.snippet}`.toLowerCase();
  const matched = rule.phrases.filter((phrase) => haystack.includes(phrase));

  if (matched.length === 0) {
    return {
      classification: "unverified",
      matchedKeywords: [],
      explanation:
        `No explicit evidence phrase for "${category.replace(/_/g, " ")}" was found in this result's title/snippet — ` +
        `insufficient evidence to classify this as a real buying-intent signal.`,
    };
  }

  return {
    classification: rule.classification,
    matchedKeywords: matched,
    explanation:
      `Matched ${matched.length} evidence phrase(s) for "${category.replace(/_/g, " ")}" ` +
      `(${matched.map((m) => `"${m.trim()}"`).join(", ")}) in the result title/snippet.`,
  };
}

/** Confidence 0-100: baseline on matched-phrase count, boosted when the scoped company name itself appears in the result text (never above 100, never fabricated beyond these two real signals). */
function scoreConfidence(matchedCount: number, companyMentioned: boolean): number {
  if (matchedCount === 0) return 10;
  let score = Math.min(40 + matchedCount * 15, 85);
  if (companyMentioned) score = Math.min(score + 15, 100);
  return score;
}

export interface BuyingIntentScanOptions {
  manager?: SearchProviderManager;
  timeoutMs?: number;
}

/**
 * Runs one search per applicable category and classifies every raw result.
 * Returns ALL classified candidates (including "unverified" ones) so a
 * caller/route can decide its own persistence policy — this function never
 * writes to the database itself (same separation as
 * discoverCompetitorCandidates, which is also pure search+score).
 */
export async function scanForBuyingIntentSignals(
  input: BuyingIntentScanInput,
  options: BuyingIntentScanOptions = {},
): Promise<BuyingIntentScanResult> {
  const manager = options.manager ?? getCompetitorSearchProviders();
  const statuses = manager.statuses();
  const anyConfigured = statuses.some((s) => s.status !== "not_configured");

  const queries = buildBuyingIntentQueries(input);

  if (!anyConfigured) {
    return {
      configured: false,
      message:
        "No search provider is configured (Tavily/SearXNG/Exa/SerpAPI all unset). Buying-intent search cannot run " +
        "until at least one is configured — refusing to fabricate signals.",
      queriesRun: queries.map((q) => q.query),
      signals: [],
      providerAttempts: [],
    };
  }

  if (queries.length === 0) {
    return {
      configured: true,
      message:
        "No query could be built from the supplied input — provide at least a productCategory, industry, companyName, or keywords.",
      queriesRun: [],
      signals: [],
      providerAttempts: [],
    };
  }

  const signals: BuyingIntentSignalCandidate[] = [];
  const providerAttempts: BuyingIntentScanResult["providerAttempts"] = [];
  const companyLower = input.companyName?.trim().toLowerCase() || null;

  for (const { category, query } of queries) {
    const searchResult = await manager.search(query, { maxResults: MAX_RESULTS_PER_QUERY, timeoutMs: options.timeoutMs });
    providerAttempts.push({ query, category, attempts: searchResult.attempts, providerUsed: searchResult.providerUsed });

    for (const result of searchResult.results) {
      if (!result.url || !result.title) continue; // Never store a signal with no real source URL/title.
      const { classification, matchedKeywords, explanation } = classifyResult(category, result);
      const companyMentioned = companyLower
        ? `${result.title} ${result.snippet}`.toLowerCase().includes(companyLower)
        : false;

      signals.push({
        category,
        classification,
        confidenceScore: scoreConfidence(matchedKeywords.length, companyMentioned),
        sourceUrl: result.url,
        sourceProvider: result.provider,
        queryUsed: query,
        publishedAt: null, // NormalizedSearchResult doesn't carry a publication date today — honestly left null, never guessed.
        evidenceExcerpt: (result.snippet || result.title).slice(0, 1000),
        relevanceExplanation: explanation,
        matchedKeywords,
        title: result.title,
      });
    }
  }

  return {
    configured: true,
    message: `Ran ${queries.length} queries across ${new Set(providerAttempts.flatMap((a) => a.attempts.map((x) => x.provider))).size} candidate provider(s).`,
    queriesRun: queries.map((q) => q.query),
    signals: signals.slice(0, MAX_SIGNALS_RETURNED),
    providerAttempts,
  };
}
