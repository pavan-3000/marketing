import { describe, it, expect } from "vitest";
import {
  COMPETITOR_INTELLIGENCE_PRESETS,
  DEFAULT_COMPETITOR_INTELLIGENCE_PRESET,
  resolveCompetitorIntelligencePreset,
  listCompetitorIntelligencePresets,
} from "../src/lib/competitorIntelligencePresets.js";

describe("competitorIntelligencePresets", () => {
  it("defines exactly the three spec'd presets with the spec'd caps", () => {
    expect(COMPETITOR_INTELLIGENCE_PRESETS.quick).toMatchObject({
      maxQueries: 3,
      maxCandidatesToCrawl: 5,
      pagesPerCompetitor: 2,
    });
    expect(COMPETITOR_INTELLIGENCE_PRESETS.balanced).toMatchObject({
      maxCandidatesToCrawl: 10,
      pagesPerCompetitor: 3,
    });
    expect(COMPETITOR_INTELLIGENCE_PRESETS.deep).toMatchObject({
      maxCandidatesToCrawl: 20,
      pagesPerCompetitor: 8,
    });
    // Balanced: 5-8 queries, Deep: 10-15 queries — stored as the upper bound
    // of each range (a cap, never a forced minimum — see buildDiscoveryQueries).
    expect(COMPETITOR_INTELLIGENCE_PRESETS.balanced.maxQueries).toBeGreaterThanOrEqual(5);
    expect(COMPETITOR_INTELLIGENCE_PRESETS.balanced.maxQueries).toBeLessThanOrEqual(8);
    expect(COMPETITOR_INTELLIGENCE_PRESETS.deep.maxQueries).toBeGreaterThanOrEqual(10);
    expect(COMPETITOR_INTELLIGENCE_PRESETS.deep.maxQueries).toBeLessThanOrEqual(15);
  });

  it("defaults to 'balanced'", () => {
    expect(DEFAULT_COMPETITOR_INTELLIGENCE_PRESET).toBe("balanced");
    expect(resolveCompetitorIntelligencePreset(undefined).id).toBe("balanced");
    expect(resolveCompetitorIntelligencePreset(null).id).toBe("balanced");
  });

  it("resolves a real preset id, and falls back to balanced for an unknown/invalid one rather than throwing", () => {
    expect(resolveCompetitorIntelligencePreset("quick").id).toBe("quick");
    expect(resolveCompetitorIntelligencePreset("deep").id).toBe("deep");
    expect(resolveCompetitorIntelligencePreset("not-a-real-preset").id).toBe("balanced");
  });

  it("lists all four presets for a UI selector, incremental first and deep last", () => {
    const list = listCompetitorIntelligencePresets();
    expect(list.map((p) => p.id)).toEqual(["incremental", "quick", "balanced", "deep"]);
  });

  it("defines a smaller-than-quick 'incremental' preset for the 1-2-per-search discover/search-again flow", () => {
    expect(COMPETITOR_INTELLIGENCE_PRESETS.incremental).toMatchObject({
      maxVerifiedRelevant: 2,
    });
    expect(COMPETITOR_INTELLIGENCE_PRESETS.incremental.maxQueries).toBeLessThanOrEqual(COMPETITOR_INTELLIGENCE_PRESETS.quick.maxQueries);
    expect(COMPETITOR_INTELLIGENCE_PRESETS.incremental.maxCandidatesToCrawl).toBeLessThanOrEqual(COMPETITOR_INTELLIGENCE_PRESETS.quick.maxCandidatesToCrawl);
    expect(resolveCompetitorIntelligencePreset("incremental").id).toBe("incremental");
  });

  it("escalates every real cap strictly from quick -> balanced -> deep (never a regression at a higher preset)", () => {
    const { quick, balanced, deep } = COMPETITOR_INTELLIGENCE_PRESETS;
    expect(quick.maxQueries).toBeLessThan(balanced.maxQueries);
    expect(balanced.maxQueries).toBeLessThan(deep.maxQueries);
    expect(quick.maxCandidatesToCrawl).toBeLessThan(balanced.maxCandidatesToCrawl);
    expect(balanced.maxCandidatesToCrawl).toBeLessThan(deep.maxCandidatesToCrawl);
    expect(quick.pagesPerCompetitor).toBeLessThan(balanced.pagesPerCompetitor);
    expect(balanced.pagesPerCompetitor).toBeLessThan(deep.pagesPerCompetitor);
  });
});
