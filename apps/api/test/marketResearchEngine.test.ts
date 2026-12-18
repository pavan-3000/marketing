import { describe, it, expect } from "vitest";
import { buildResearchQueries, runMarketResearch } from "../src/lib/marketResearchEngine.js";
import {
  SearchProviderManager,
  type NormalizedSearchResult,
  type SearchProvider,
  type SearchProviderStatus,
} from "../src/lib/searchProviderManager.js";

function fakeProvider(name: string, results: NormalizedSearchResult[]): SearchProvider {
  return {
    name,
    status: (): SearchProviderStatus => "available",
    search: async () => results,
  };
}

function result(partial: Partial<NormalizedSearchResult>): NormalizedSearchResult {
  return {
    title: "",
    url: "https://example.com/post",
    snippet: "",
    provider: "tavily",
    query: "q",
    discoveredAt: new Date().toISOString(),
    ...partial,
  };
}

describe("buildResearchQueries", () => {
  it("never fabricates queries when no real industry has been detected yet", () => {
    expect(buildResearchQueries(null)).toEqual([]);
    expect(buildResearchQueries({ industries: [], geographies: [], segments: [], rationale: "" })).toEqual([]);
  });

  it("builds a real, bounded query set from the detected industry", () => {
    const queries = buildResearchQueries({
      industries: ["restaurant"],
      geographies: [],
      segments: [],
      rationale: "",
    });
    const types = queries.map((q) => q.researchType);
    expect(types).toContain("industry_overview");
    expect(types).toContain("market_trends");
    expect(types).toContain("competitive_landscape");
    expect(types).not.toContain("geographic_markets");
    for (const q of queries) expect(q.query).toContain("restaurant");
  });

  it("adds a geographic_markets query only when a real (non-placeholder) geography was detected", () => {
    const withGeo = buildResearchQueries({
      industries: ["restaurant"],
      geographies: ["Austin, TX"],
      segments: [],
      rationale: "",
    });
    expect(withGeo.find((q) => q.researchType === "geographic_markets")?.query).toContain("Austin, TX");

    const withPlaceholder = buildResearchQueries({
      industries: ["restaurant"],
      geographies: ["Global (no region detected)"],
      segments: [],
      rationale: "",
    });
    expect(withPlaceholder.find((q) => q.researchType === "geographic_markets")).toBeUndefined();
  });

  it("adds an industry_segments query only when a real segment was detected", () => {
    const queries = buildResearchQueries({
      industries: ["restaurant"],
      geographies: [],
      segments: ["fast casual"],
      rationale: "",
    });
    expect(queries.find((q) => q.researchType === "industry_segments")?.query).toContain("fast casual");
  });
});

describe("runMarketResearch", () => {
  it("persists real search results, tagged by research_type and provider, with a rank-based (never fabricated) confidence", async () => {
    const manager = new SearchProviderManager([
      fakeProvider("tavily", [
        result({ title: "Restaurant industry overview 2026", snippet: "The restaurant industry is growing.", url: "https://a.com" }),
        result({ title: "Second result", snippet: "More context.", url: "https://b.com" }),
      ]),
    ]);

    const run = await runMarketResearch(manager, [{ researchType: "industry_overview", query: "restaurant industry overview" }]);

    expect(run.findings).toHaveLength(2);
    expect(run.findings[0].researchType).toBe("industry_overview");
    expect(run.findings[0].source).toBe("tavily");
    expect(run.findings[0].sourceUrl).toBe("https://a.com");
    expect(run.findings[0].confidence).toBeGreaterThan(run.findings[1].confidence);
    expect(run.queryAttempts[0].resultCount).toBe(2);
  });

  it("degrades a single query to an honest empty result when every provider is unconfigured, without aborting the rest of the run", async () => {
    const manager = new SearchProviderManager([]); // no providers configured at all
    const run = await runMarketResearch(manager, [
      { researchType: "industry_overview", query: "a" },
      { researchType: "market_trends", query: "b" },
    ]);

    expect(run.findings).toEqual([]);
    expect(run.queryAttempts).toHaveLength(2);
    expect(run.queryAttempts[0].attempts).toEqual([]);
  });

  it("skips a result with no snippet rather than persisting an empty finding", async () => {
    const manager = new SearchProviderManager([fakeProvider("tavily", [result({ snippet: "" })])]);
    const run = await runMarketResearch(manager, [{ researchType: "industry_overview", query: "a" }]);
    expect(run.findings).toEqual([]);
  });
});
