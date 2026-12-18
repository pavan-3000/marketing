import { describe, it, expect, beforeEach } from "vitest";
import { ExaSearchConnector, NotConfiguredError as ExaNotConfiguredError, RateLimitedError as ExaRateLimitedError } from "../src/connectors/exaSearchConnector.js";
import { SerpApiSearchConnector, NotConfiguredError as SerpApiNotConfiguredError, RateLimitedError as SerpApiRateLimitedError } from "../src/connectors/serpApiSearchConnector.js";
import { SerperSearchConnector, NotConfiguredError as SerperNotConfiguredError, RateLimitedError as SerperRateLimitedError } from "../src/connectors/serperSearchConnector.js";
import { SearxngSearchConnector, NotConfiguredError as SearxngNotConfiguredError, RateLimitedError as SearxngRateLimitedError } from "../src/connectors/searxngSearchConnector.js";
import { getConnector } from "../src/connectors/registry.js";
import { clearSearchResultCache } from "../src/lib/searchResultCache.js";
import type { ConnectorConfig } from "../src/connectors/types.js";

beforeEach(() => {
  clearSearchResultCache();
});

const enabledConfig: ConnectorConfig = { rateLimitPerMinute: 100, enabled: true, termsNote: "test" };

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
}

describe("ExaSearchConnector", () => {
  it("never fabricates a result when EXA_API_KEY is unset", async () => {
    const connector = new ExaSearchConnector(null, fakeFetch(200, { results: [] }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(ExaNotConfiguredError);
  });

  it("parses a real Exa response shape into DiscoveredOrganization", async () => {
    const connector = new ExaSearchConnector("key", fakeFetch(200, {
      results: [{ title: "Acme Robotics", url: "https://www.acmerobotics.example/about", text: "Acme builds robots" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(1);
    expect(result.organizations[0].domain).toBe("acmerobotics.example");
    expect(result.organizations[0].rawMetadata.sourceProvider).toBe("exa-search");
  });

  it("classifies HTTP 402/429 as a rate/quota-limit error, not a silent empty result", async () => {
    const connector = new ExaSearchConnector("key", fakeFetch(402, { error: "payment required" }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(ExaRateLimitedError);
  });

  it("is registered in the connector registry as exa-search", () => {
    expect(getConnector("exa-search")).toBeInstanceOf(ExaSearchConnector);
  });
});

describe("SerpApiSearchConnector", () => {
  it("never fabricates a result when SERPAPI_API_KEY is unset", async () => {
    const connector = new SerpApiSearchConnector(null, fakeFetch(200, { organic_results: [] }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SerpApiNotConfiguredError);
  });

  it("parses a real SerpApi response shape into DiscoveredOrganization", async () => {
    const connector = new SerpApiSearchConnector("key", fakeFetch(200, {
      search_metadata: { status: "Success" },
      organic_results: [{ title: "Acme Robotics", link: "https://www.acmerobotics.example/about", snippet: "Acme builds robots" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(1);
    expect(result.organizations[0].domain).toBe("acmerobotics.example");
    expect(result.organizations[0].rawMetadata.sourceProvider).toBe("serpapi-search");
  });

  it("classifies HTTP 429 as a rate-limit error", async () => {
    const connector = new SerpApiSearchConnector("key", fakeFetch(429, { error: "rate limited" }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SerpApiRateLimitedError);
  });

  it("is registered in the connector registry as serpapi-search", () => {
    expect(getConnector("serpapi-search")).toBeInstanceOf(SerpApiSearchConnector);
  });
});

describe("SerperSearchConnector", () => {
  it("never fabricates a result when SERPER_API_KEY is unset", async () => {
    const connector = new SerperSearchConnector(null, fakeFetch(200, { organic: [] }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SerperNotConfiguredError);
  });

  it("parses a real Serper response shape into DiscoveredOrganization", async () => {
    const connector = new SerperSearchConnector("key", fakeFetch(200, {
      organic: [{ title: "Acme Robotics", link: "https://www.acmerobotics.example/about", snippet: "Acme builds robots" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(1);
    expect(result.organizations[0].domain).toBe("acmerobotics.example");
    expect(result.organizations[0].rawMetadata.sourceProvider).toBe("serper-search");
  });

  it("classifies HTTP 429 as a rate-limit error", async () => {
    const connector = new SerperSearchConnector("key", fakeFetch(429, {}));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SerperRateLimitedError);
  });

  it("is registered in the connector registry as serper-search", () => {
    expect(getConnector("serper-search")).toBeInstanceOf(SerperSearchConnector);
  });
});

describe("SearxngSearchConnector", () => {
  it("never fabricates a result when SEARXNG_BASE_URL is unset", async () => {
    const connector = new SearxngSearchConnector(null, null, fakeFetch(200, { results: [] }));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SearxngNotConfiguredError);
  });

  it("parses a real SearXNG response shape into DiscoveredOrganization", async () => {
    const connector = new SearxngSearchConnector("http://searxng.local", null, fakeFetch(200, {
      results: [{ title: "Acme Robotics", url: "https://www.acmerobotics.example/about", content: "Acme builds robots" }],
    }));
    const result = await connector.discover({ query: "Acme Robotics" }, enabledConfig);
    expect(result.organizations).toHaveLength(1);
    expect(result.organizations[0].domain).toBe("acmerobotics.example");
    expect(result.organizations[0].rawMetadata.sourceProvider).toBe("searxng-search");
  });

  it("classifies HTTP 429 as a rate-limit error", async () => {
    const connector = new SearxngSearchConnector("http://searxng.local", null, fakeFetch(429, {}));
    await expect(connector.discover({ query: "x" }, enabledConfig)).rejects.toThrow(SearxngRateLimitedError);
  });

  it("has its own 'self_hosted_search' connector_type, distinct from 'licensed_api'", () => {
    expect(new SearxngSearchConnector("http://searxng.local").type).toBe("self_hosted_search");
  });

  it("is registered in the connector registry as searxng-search", () => {
    expect(getConnector("searxng-search")).toBeInstanceOf(SearxngSearchConnector);
  });
});
