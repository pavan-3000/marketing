/**
 * Competitor classification (spec section 4): direct / indirect /
 * alternative / emerging. Deterministic, keyword-overlap-based — never an
 * LLM guess presented as fact, and never defaults to "direct" by
 * assumption. Returns null (no classification) when there isn't enough real
 * evidence yet (no keywords extracted for one or both sides) — the caller
 * leaves `competitor_type` unset rather than writing a low-confidence
 * guess.
 */

export type CompetitorType = "direct" | "indirect" | "alternative" | "emerging";

/** Jaccard-style overlap between two already-extracted keyword sets — reuses real, already-crawled data, never a new crawl. */
function overlapRatio(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a.map((k) => k.toLowerCase()));
  const setB = new Set(b.map((k) => k.toLowerCase()));
  let shared = 0;
  for (const k of setA) if (setB.has(k)) shared++;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : shared / union;
}

export interface ClassifyCompetitorInput {
  ownKeywords: string[];
  competitorKeywords: string[];
  /** The competitor's crawled snapshot recency in days — an "emerging" classification requires freshly-discovered evidence (first crawl within this window), not a guess about company age. */
  firstCrawledDaysAgo: number | null;
}

export function classifyCompetitor(input: ClassifyCompetitorInput): CompetitorType | null {
  const { ownKeywords, competitorKeywords, firstCrawledDaysAgo } = input;
  if (ownKeywords.length === 0 || competitorKeywords.length === 0) return null;

  const overlap = overlapRatio(ownKeywords, competitorKeywords);

  if (firstCrawledDaysAgo !== null && firstCrawledDaysAgo <= 30 && overlap >= 0.15) {
    return "emerging";
  }
  if (overlap >= 0.35) return "direct";
  if (overlap >= 0.12) return "indirect";
  return "alternative";
}
