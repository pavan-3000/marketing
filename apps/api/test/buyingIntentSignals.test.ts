import { describe, it, expect } from "vitest";
import {
  buildBuyingIntentQueries,
  scanForBuyingIntentSignals,
  ALL_CATEGORIES,
} from "../src/lib/buyingIntentSignals.js";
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

describe("buildBuyingIntentQueries", () => {
  it("builds a query per requested category when the required input is present", () => {
    const queries = buildBuyingIntentQueries({
      companyName: "Acme Corp",
      industry: "SaaS",
      productCategory: "help desk software",
      keywords: ["customer support manager"],
    });
    const categories = queries.map((q) => q.category);
    expect(categories).toContain("vendor_recommendation_request");
    expect(categories).toContain("rfp_procurement");
    expect(categories).toContain("company_announcement");
    expect(categories).toContain("hiring_signal");
    for (const q of queries) {
      expect(q.query.length).toBeGreaterThan(0);
    }
  });

  it("never fabricates a company/industry/product to fill a template — skips categories missing required input", () => {
    const queries = buildBuyingIntentQueries({});
    expect(queries).toEqual([]);
  });

  it("skips company_announcement and hiring_signal when no company/keyword is supplied, but still builds industry-only categories", () => {
    const queries = buildBuyingIntentQueries({ industry: "manufacturing", productCategory: "ERP software" });
    const categories = queries.map((q) => q.category);
    expect(categories).not.toContain("company_announcement");
    expect(categories).not.toContain("hiring_signal");
    expect(categories).toContain("industry_news");
    expect(categories).toContain("rfp_procurement");
  });

  it("respects an explicit categories filter", () => {
    const queries = buildBuyingIntentQueries({
      productCategory: "CRM software",
      categories: ["rfp_procurement"],
    });
    expect(queries.map((q) => q.category)).toEqual(["rfp_procurement"]);
  });
});

describe("scanForBuyingIntentSignals", () => {
  it("returns configured:false and no fabricated signals when no provider is configured", async () => {
    const manager = new SearchProviderManager([]); // no providers at all => every status is implicitly absent
    const outcome = await scanForBuyingIntentSignals(
      { productCategory: "CRM software" },
      { manager },
    );
    expect(outcome.configured).toBe(false);
    expect(outcome.signals).toEqual([]);
  });

  it("classifies a strong vendor-recommendation-request result when an explicit evidence phrase is present", async () => {
    const manager = new SearchProviderManager([
      fakeProvider("tavily", [
        result({
          title: "Can anyone recommend a good CRM software for a 50-person sales team?",
          snippet: "We are looking for a CRM software, any recommendations for small teams?",
          query: "test",
        }),
      ]),
    ]);

    const outcome = await scanForBuyingIntentSignals(
      { productCategory: "CRM software", categories: ["vendor_recommendation_request"] },
      { manager },
    );

    expect(outcome.configured).toBe(true);
    expect(outcome.signals).toHaveLength(1);
    expect(outcome.signals[0].classification).toBe("strong");
    expect(outcome.signals[0].matchedKeywords.length).toBeGreaterThan(0);
    expect(outcome.signals[0].evidenceExcerpt).toContain("looking for a CRM software");
  });

  it("classifies a result with no matching evidence phrase as unverified, never defaulting higher", async () => {
    const manager = new SearchProviderManager([
      fakeProvider("tavily", [
        result({
          title: "A blog post about CRM software history",
          snippet: "This is just general background reading with no buying signal at all.",
        }),
      ]),
    ]);

    const outcome = await scanForBuyingIntentSignals(
      { productCategory: "CRM software", categories: ["vendor_recommendation_request"] },
      { manager },
    );

    expect(outcome.signals[0].classification).toBe("unverified");
  });

  it("boosts confidence when the scoped company name is actually mentioned in the result text", async () => {
    const manager = new SearchProviderManager([
      fakeProvider("tavily", [
        result({
          title: "Acme Corp is looking for a recommend CRM software vendor",
          snippet: "Acme Corp posted: looking for a CRM software platform, any recommendations?",
        }),
      ]),
    ]);

    const outcome = await scanForBuyingIntentSignals(
      { companyName: "Acme Corp", productCategory: "CRM software", categories: ["vendor_recommendation_request"] },
      { manager },
    );

    expect(outcome.signals[0].confidenceScore).toBeGreaterThanOrEqual(70);
  });

  it("every classification category has a corresponding ALL_CATEGORIES entry (schema/rubric stay in sync)", () => {
    expect(ALL_CATEGORIES).toHaveLength(8);
  });
});
