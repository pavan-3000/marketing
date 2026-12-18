import { describe, it, expect } from "vitest";
import {
  fromContentGaps,
  fromConversionOpportunities,
  fromMarketResearch,
} from "../src/lib/growthOpportunityGenerator.js";

describe("fromContentGaps", () => {
  it("builds one keyword_gap opportunity per competitor with real gap keywords, never for an empty gap", () => {
    const opportunities = fromContentGaps([
      { competitorName: "Acme", gapKeywords: ["catering", "delivery", "loyalty program"] },
      { competitorName: "Empty Co", gapKeywords: [] },
    ]);
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0].dedupeKey).toBe("keyword_gap:Acme");
    expect(opportunities[0].category).toBe("keyword_gap");
    expect(opportunities[0].evidence).toContain("catering");
    expect(opportunities[0].recommendedAction).toContain("catering");
  });

  it("scales estimated impact with the real number of gap keywords, never a fixed value", () => {
    const [small] = fromContentGaps([{ competitorName: "A", gapKeywords: ["x"] }]);
    const [large] = fromContentGaps([{ competitorName: "B", gapKeywords: ["1", "2", "3", "4", "5", "6"] }]);
    expect(small.estimatedImpact).toBe("low");
    expect(large.estimatedImpact).toBe("high");
  });

  it("produces a stable dedupe key so re-running never creates a duplicate for the same competitor", () => {
    const first = fromContentGaps([{ competitorName: "Acme", gapKeywords: ["a"] }]);
    const second = fromContentGaps([{ competitorName: "Acme", gapKeywords: ["a", "b"] }]);
    expect(first[0].dedupeKey).toBe(second[0].dedupeKey);
  });
});

describe("fromConversionOpportunities", () => {
  it("includes high/medium severity issues but never low severity", () => {
    const opportunities = fromConversionOpportunities([
      { issueType: "broken_link", url: "https://site.com/a", detail: "A broken link", severity: "high" },
      { issueType: "missing_meta", url: "https://site.com/b", detail: "Missing meta description", severity: "medium" },
      { issueType: "slow_image", url: "https://site.com/c", detail: "A slow image", severity: "low" },
    ]);
    expect(opportunities).toHaveLength(2);
    expect(opportunities.map((o) => o.category)).toEqual(["conversion_improvement", "conversion_improvement"]);
    expect(opportunities[0].estimatedImpact).toBe("high");
    expect(opportunities[1].estimatedImpact).toBe("medium");
  });

  it("keys deduplication on issue type + url so the same real issue never duplicates across runs", () => {
    const run1 = fromConversionOpportunities([{ issueType: "broken_link", url: "https://site.com/a", detail: "x", severity: "high" }]);
    const run2 = fromConversionOpportunities([{ issueType: "broken_link", url: "https://site.com/a", detail: "y", severity: "high" }]);
    expect(run1[0].dedupeKey).toBe(run2[0].dedupeKey);
  });
});

describe("fromMarketResearch", () => {
  it("maps geographic_markets findings to geographic_expansion opportunities with real source references", () => {
    const opportunities = fromMarketResearch([
      {
        researchType: "geographic_markets",
        query: "restaurant market Austin, TX",
        title: "Austin restaurant market growing",
        summary: "The Austin restaurant scene is expanding rapidly.",
        sourceUrl: "https://news.example.com/austin",
      },
    ]);
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0].category).toBe("geographic_expansion");
    expect(opportunities[0].sourceReferences[0].url).toBe("https://news.example.com/austin");
  });

  it("ignores research types with no direct honest opportunity mapping, never force-fitting a category", () => {
    const opportunities = fromMarketResearch([
      { researchType: "industry_terminology", query: "restaurant glossary", title: null, summary: "x", sourceUrl: null },
    ]);
    expect(opportunities).toEqual([]);
  });

  it("groups multiple findings for the same query into one deduplicated opportunity", () => {
    const opportunities = fromMarketResearch([
      { researchType: "emerging_opportunities", query: "restaurant emerging trends", title: "A", summary: "first", sourceUrl: "https://a.com" },
      { researchType: "emerging_opportunities", query: "restaurant emerging trends", title: "B", summary: "second", sourceUrl: "https://b.com" },
    ]);
    expect(opportunities).toHaveLength(1);
    expect(opportunities[0].sourceReferences).toHaveLength(2);
  });
});
