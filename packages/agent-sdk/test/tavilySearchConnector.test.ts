import { describe, it, expect, beforeEach } from "vitest";
import { TavilySearchConnector, NotConfiguredError } from "../src/connectors/tavilySearchConnector.js";
import { clearSearchResultCache } from "../src/lib/searchResultCache.js";
import type { ConnectorConfig } from "../src/connectors/types.js";

// searchResultCache.ts is a shared, process-level cache (credit-saving
// measure) — several tests below deliberately reuse the same query string
// against a fresh fakeFetch mock, which a stale cache entry would shadow.
// Cleared before every test so each one genuinely exercises its own mock.
beforeEach(() => {
  clearSearchResultCache();
});

/**
 * Regression coverage for Phase 1 ("organization identity and website
 * classification"). Root cause reproduced here directly: a live tenant row
 * for "Intero Restaurant - Austin, TX" had domain = 'yelp.com' and
 * source_confidence = 'verified' because the connector previously turned
 * ANY result URL's hostname into the organization's domain. These tests
 * exercise the real connector + the real sourceClassification.ts module
 * together, not a reimplementation of either.
 */

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

const enabledConfig: ConnectorConfig = { rateLimitPerMinute: 100, enabled: true, termsNote: "test" };

describe("TavilySearchConnector — source classification (Phase 1)", () => {
  it("never fabricates a result when TAVILY_API_KEY is unset", async () => {
    const connector = new TavilySearchConnector(null, fakeFetch(200, { results: [] }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(NotConfiguredError);
  });

  it("a restaurant found through Yelp is NOT given yelp.com as its domain (live-reproduced bug)", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [
        {
          title: "Intero Restaurant - Austin, TX",
          url: "https://www.yelp.com/biz/intero-restaurant-austin?start=20",
          content: "Reviews for Intero Restaurant in Austin, TX",
        },
      ],
    }));
    const result = await connector.discover({ query: "Intero Restaurant Austin TX" }, enabledConfig);
    expect(result.organizations).toHaveLength(1);
    const org = result.organizations[0];
    expect(org.name).toBe("Intero Restaurant - Austin, TX");
    expect(org.domain).toBeUndefined(); // never yelp.com
    expect(org.sourceUrl).toBe("https://www.yelp.com/biz/intero-restaurant-austin?start=20"); // preserved
    expect(org.rawMetadata.sourceUrlClassification).toBe("directory_listing");
    expect(org.rawMetadata.sourceProvider).toBe("tavily-search");
  });

  it("a company found through a directory listing (Justdial) is not given the directory's domain", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [{ title: "Sharma Textiles", url: "https://www.justdial.com/Mumbai/Sharma-Textiles" }],
    }));
    const result = await connector.discover({ query: "Sharma Textiles Mumbai" }, enabledConfig);
    expect(result.organizations[0].domain).toBeUndefined();
    expect(result.organizations[0].rawMetadata.sourceUrlClassification).toBe("directory_listing");
  });

  it("a result that is itself an article/listicle (not an organization at all) is rejected outright, not kept with a blank domain (Sprint 1.4 P0 fix)", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [{ title: "Acme Robotics named in Forbes' Top 10 startups", url: "https://www.forbes.com/best-startups-2026/acme-robotics" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(0);
  });

  it("an organization with a genuine official website gets that domain recorded directly", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [{ title: "Acme Robotics", url: "https://www.acmerobotics.example/about" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics official site" }, enabledConfig);
    expect(result.organizations[0].domain).toBe("acmerobotics.example");
    expect(result.organizations[0].rawMetadata.sourceUrlClassification).toBe("unknown");
    expect(result.organizations[0].rawMetadata.officialWebsiteResolution).toBe("direct");
  });

  it("an organization without any official website in the batch is preserved with no domain", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [{ title: "Downtown Diner", url: "https://www.yelp.com/biz/downtown-diner" }],
    }));
    const result = await connector.discover({ query: "Downtown Diner" }, enabledConfig);
    expect(result.organizations).toHaveLength(1); // organization preserved
    expect(result.organizations[0].name).toBe("Downtown Diner");
    expect(result.organizations[0].domain).toBeUndefined();
  });

  it("when a directory URL AND an official website both appear in the same batch for the same org, the official one is used as independent supporting evidence", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [
        { title: "Intero Restaurant Austin", url: "https://www.yelp.com/biz/intero-restaurant-austin" },
        { title: "Intero Restaurant Austin — Home", url: "https://www.interorestaurant.example/" },
      ],
    }));
    const result = await connector.discover({ query: "Intero Restaurant Austin TX" }, enabledConfig);
    const yelpOrg = result.organizations.find((o) => o.sourceUrl.includes("yelp.com"))!;
    expect(yelpOrg.domain).toBe("interorestaurant.example");
    expect(yelpOrg.rawMetadata.officialWebsiteResolution).toBe("independent_supporting_evidence");
  });

  it("duplicate organization discovered through different sources: both rows preserve their own source_url/classification independently", async () => {
    const connector = new TavilySearchConnector("key", fakeFetch(200, {
      results: [
        { title: "Acme Robotics", url: "https://www.yelp.com/biz/acme-robotics" },
        { title: "Acme Robotics", url: "https://www.acmerobotics.example" },
      ],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(2);
    expect(result.organizations.map((o) => o.rawMetadata.sourceUrlClassification).sort()).toEqual(
      ["directory_listing", "unknown"],
    );
  });
});
