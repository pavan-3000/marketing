/**
 * competitorIntelligencePresets.ts — three user-selectable performance
 * presets for Competitor Intelligence (auto-discovery +
 * per-tracked-competitor crawling). Every number here is a CAP, never a
 * forced minimum: discovery still only ever runs the real, profile-derived
 * query templates that genuinely apply (buildDiscoveryQueries in
 * competitorDiscoveryProvider.ts never fabricates a query to hit a target
 * count), and a competitor crawl still skips a path that 404s rather than
 * forcing a fixed page count. A preset bounds how much REAL work is
 * attempted, not how much is guaranteed to be found.
 */

export type CompetitorIntelligencePresetId = "incremental" | "quick" | "balanced" | "deep";

export interface CompetitorIntelligencePreset {
  id: CompetitorIntelligencePresetId;
  label: string;
  description: string;
  /** Upper bound on how many real, profile-derived search queries are run per discovery. */
  maxQueries: number;
  /** Raw per-query result cap handed to the search provider. */
  maxResultsPerQuery: number;
  /** Upper bound on how many surviving raw candidates are actually crawled + relevance-scored. */
  maxCandidatesToCrawl: number;
  /** Upper bound on how many verified-relevant candidates are returned. */
  maxVerifiedRelevant: number;
  /** Upper bound on how many of COMPETITOR_CANDIDATE_PATHS are attempted per tracked competitor crawl (a path that 404s is skipped, never padded). */
  pagesPerCompetitor: number;
  /** How many candidate crawls run concurrently during discovery (bounded concurrency, not unbounded Promise.all). */
  crawlConcurrency: number;
}

export const COMPETITOR_INTELLIGENCE_PRESETS: Record<CompetitorIntelligencePresetId, CompetitorIntelligencePreset> = {
  incremental: {
    id: "incremental",
    label: "Incremental Search",
    description: "Smallest unit of work: up to 3 search queries, stopping as soon as 2 verified, relevant candidates are found. Used by the 'Discover competitors' / 'Search Again' flow so results appear quickly and a user can keep searching in small batches instead of waiting on one large run.",
    maxQueries: 3,
    maxResultsPerQuery: 5,
    maxCandidatesToCrawl: 4,
    maxVerifiedRelevant: 2,
    pagesPerCompetitor: 2,
    crawlConcurrency: 2,
  },
  quick: {
    id: "quick",
    label: "Quick Scan",
    description: "Fastest: up to 3 search queries, 5 candidates, 2 pages per tracked competitor. Prioritizes fast keyword extraction over breadth.",
    maxQueries: 3,
    maxResultsPerQuery: 5,
    maxCandidatesToCrawl: 5,
    maxVerifiedRelevant: 5,
    pagesPerCompetitor: 2,
    crawlConcurrency: 3,
  },
  balanced: {
    id: "balanced",
    label: "Balanced",
    description: "Default: up to 5-8 search queries, 10 candidates, 3 pages per tracked competitor, with keyword normalization and opportunity ranking.",
    maxQueries: 8,
    maxResultsPerQuery: 5,
    maxCandidatesToCrawl: 10,
    maxVerifiedRelevant: 8,
    pagesPerCompetitor: 3,
    crawlConcurrency: 3,
  },
  deep: {
    id: "deep",
    label: "Deep Research",
    description: "Most thorough: up to 10-15 search queries, 20 candidates, 5-8 pages per tracked competitor, for broader keyword and positioning analysis.",
    maxQueries: 15,
    maxResultsPerQuery: 5,
    maxCandidatesToCrawl: 20,
    maxVerifiedRelevant: 15,
    pagesPerCompetitor: 8,
    crawlConcurrency: 4,
  },
};

export const DEFAULT_COMPETITOR_INTELLIGENCE_PRESET: CompetitorIntelligencePresetId = "balanced";

export function resolveCompetitorIntelligencePreset(
  id: string | null | undefined,
): CompetitorIntelligencePreset {
  if (id && id in COMPETITOR_INTELLIGENCE_PRESETS) {
    return COMPETITOR_INTELLIGENCE_PRESETS[id as CompetitorIntelligencePresetId];
  }
  return COMPETITOR_INTELLIGENCE_PRESETS[DEFAULT_COMPETITOR_INTELLIGENCE_PRESET];
}

export function listCompetitorIntelligencePresets(): CompetitorIntelligencePreset[] {
  return [
    COMPETITOR_INTELLIGENCE_PRESETS.incremental,
    COMPETITOR_INTELLIGENCE_PRESETS.quick,
    COMPETITOR_INTELLIGENCE_PRESETS.balanced,
    COMPETITOR_INTELLIGENCE_PRESETS.deep,
  ];
}
