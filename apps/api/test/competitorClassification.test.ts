import { describe, it, expect } from "vitest";
import { classifyCompetitor } from "../src/lib/competitorClassification.js";

describe("classifyCompetitor", () => {
  it("returns null (never a guess) when either side has no real extracted keywords yet", () => {
    expect(classifyCompetitor({ ownKeywords: [], competitorKeywords: ["a"], firstCrawledDaysAgo: null })).toBeNull();
    expect(classifyCompetitor({ ownKeywords: ["a"], competitorKeywords: [], firstCrawledDaysAgo: null })).toBeNull();
  });

  it("classifies high real keyword overlap as direct", () => {
    const result = classifyCompetitor({
      ownKeywords: ["pizza", "delivery", "catering", "loyalty"],
      competitorKeywords: ["pizza", "delivery", "catering", "rewards"],
      firstCrawledDaysAgo: 200,
    });
    expect(result).toBe("direct");
  });

  it("classifies low but non-zero overlap as indirect, not direct", () => {
    const result = classifyCompetitor({
      ownKeywords: ["pizza", "delivery", "catering"],
      competitorKeywords: ["catering", "events"],
      firstCrawledDaysAgo: 200,
    });
    expect(result).toBe("indirect");
  });

  it("classifies near-zero overlap as alternative", () => {
    const result = classifyCompetitor({
      ownKeywords: ["pizza", "delivery", "catering"],
      competitorKeywords: ["software", "saas", "api"],
      firstCrawledDaysAgo: 200,
    });
    expect(result).toBe("alternative");
  });

  it("classifies as emerging only when BOTH freshly discovered (first crawl) AND some real overlap exists", () => {
    const freshWithOverlap = classifyCompetitor({
      ownKeywords: ["pizza", "delivery", "catering"],
      competitorKeywords: ["pizza", "events"],
      firstCrawledDaysAgo: 0,
    });
    expect(freshWithOverlap).toBe("emerging");

    const freshNoOverlap = classifyCompetitor({
      ownKeywords: ["pizza", "delivery", "catering"],
      competitorKeywords: ["software", "saas"],
      firstCrawledDaysAgo: 0,
    });
    expect(freshNoOverlap).not.toBe("emerging");
  });
});
