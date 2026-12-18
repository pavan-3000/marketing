import type { GrowthPlanIcpSuggestion } from "./growthAnalyzer.js";
import type { SearchProviderManager, SearchAttempt, NormalizedSearchResult } from "./searchProviderManager.js";

/**
 * Market Research Engine (spec section 3): runs this project's own real,
 * already-extracted ICP signal (growth_analyses.recommended_icp —
 * industries/geographies/segments, never a second, parallel extraction)
 * through the EXISTING searchProviderManager infrastructure
 * (apps/api/src/lib/searchProviderManager.ts, the same manager competitor
 * auto-discovery already uses) to produce persisted, source-attributed
 * research findings. No new provider integration, no hardcoded single
 * provider, no fabricated market-size/statistic — every finding is a real
 * search result's title/snippet/url/provider, honestly re-labeled by
 * research_type.
 */

export interface ResearchQuery {
  researchType:
    | "industry_overview"
    | "industry_segments"
    | "market_trends"
    | "customer_problems"
    | "buyer_behavior"
    | "emerging_opportunities"
    | "competitive_landscape"
    | "market_positioning"
    | "geographic_markets"
    | "industry_terminology";
  query: string;
}

/** The recommendIcp-reserved "no real geography detected" placeholder (see discoverySourceRecommendations.ts) — never sent to a search provider as a real place. */
function isPlaceholderGeography(geography: string): boolean {
  return geography.toLowerCase().startsWith("global (");
}

/**
 * Builds a bounded (never unbounded — at most one industry's worth of
 * queries, capped per research_type) set of real research queries from this
 * project's own recommended ICP. Returns an empty array (never guessed
 * queries) when no industry signal exists yet — the caller surfaces that
 * honestly rather than running generic/meaningless searches.
 */
export function buildResearchQueries(icp: GrowthPlanIcpSuggestion | null): ResearchQuery[] {
  const industry = icp?.industries?.[0]?.trim();
  if (!industry) return [];
  const geography = icp?.geographies?.find((g) => g && !isPlaceholderGeography(g))?.trim();
  const geoSuffix = geography ? ` in ${geography}` : "";

  const queries: ResearchQuery[] = [
    { researchType: "industry_overview", query: `${industry} industry overview${geoSuffix}` },
    { researchType: "market_trends", query: `${industry} market trends` },
    { researchType: "customer_problems", query: `${industry} customer pain points challenges` },
    { researchType: "buyer_behavior", query: `${industry} buyer behavior purchasing decisions` },
    { researchType: "emerging_opportunities", query: `${industry} emerging opportunities growth` },
    { researchType: "competitive_landscape", query: `top ${industry} companies${geoSuffix}` },
    { researchType: "industry_terminology", query: `${industry} industry terminology glossary` },
  ];
  if (geography) {
    queries.push({ researchType: "geographic_markets", query: `${industry} market ${geography}` });
  }
  if (icp?.segments?.[0]) {
    queries.push({ researchType: "industry_segments", query: `${industry} ${icp.segments[0]} segment` });
  }
  return queries;
}

export interface MarketResearchFindingDraft {
  researchType: ResearchQuery["researchType"];
  query: string;
  title: string | null;
  summary: string;
  source: string;
  sourceUrl: string | null;
  /**
   * A simple rank-based heuristic (first real result 0.9, decreasing by
   * 0.15 per position, floor 0.3) — NOT a model-estimated or statistically
   * validated confidence. Documented here so callers/UI never present it as
   * more than that.
   */
  confidence: number;
}

export interface MarketResearchRunResult {
  findings: MarketResearchFindingDraft[];
  /** One entry per (query, provider attempted) — surfaces exactly which providers were tried/skipped/failed, per query, never hidden. */
  queryAttempts: Array<{ researchType: string; query: string; attempts: SearchAttempt[]; resultCount: number }>;
}

function rankConfidence(index: number): number {
  return Math.max(0.3, 0.9 - index * 0.15);
}

/**
 * Runs every query through the manager, one at a time (bounded by the fixed
 * query list `buildResearchQueries` returns — never unbounded). A single
 * query's total provider failure (every provider not_configured/erroring)
 * degrades ONLY that query's findings to empty and is recorded in
 * queryAttempts — it never aborts the rest of the run (spec: "provider
 * failures must not stop the entire research process").
 */
export async function runMarketResearch(
  manager: SearchProviderManager,
  queries: ResearchQuery[],
  maxResultsPerQuery = 4,
): Promise<MarketResearchRunResult> {
  const findings: MarketResearchFindingDraft[] = [];
  const queryAttempts: MarketResearchRunResult["queryAttempts"] = [];

  for (const q of queries) {
    try {
      const result = await manager.search(q.query, { maxResults: maxResultsPerQuery });
      queryAttempts.push({
        researchType: q.researchType,
        query: q.query,
        attempts: result.attempts,
        resultCount: result.results.length,
      });
      result.results.forEach((r: NormalizedSearchResult, index: number) => {
        if (!r.snippet) return;
        findings.push({
          researchType: q.researchType,
          query: q.query,
          title: r.title || null,
          summary: r.snippet,
          source: r.provider,
          sourceUrl: r.url || null,
          confidence: rankConfidence(index),
        });
      });
    } catch (err) {
      // A provider manager call should itself never throw (search() catches
      // per-provider errors internally) — this is a last-resort guard so one
      // unexpected exception still can't abort the rest of the queries.
      queryAttempts.push({
        researchType: q.researchType,
        query: q.query,
        attempts: [{ provider: "unknown", outcome: "error", message: err instanceof Error ? err.message : String(err) }],
        resultCount: 0,
      });
    }
  }

  return { findings, queryAttempts };
}
