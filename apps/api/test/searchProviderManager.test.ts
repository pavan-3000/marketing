import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  TavilySearchAdapter,
  SearXNGSearchAdapter,
  ExaSearchAdapter,
  SerpApiSearchAdapter,
  SearchProviderManager,
  SearchProviderApiError,
  SearchProviderTimeoutError,
  NotConfiguredSearchProvider,
  type SearchFetcher,
} from "../src/lib/searchProviderManager.js";
import { clearSearchResultCache } from "@devlaunch/agent-sdk";

// searchResultCache.ts is a shared, process-level credit-saving cache —
// several tests below deliberately reuse the same query string against a
// fresh fetch mock expecting a different outcome, which a stale cache entry
// would shadow. Cleared before every test so each one genuinely exercises
// its own mock rather than a cached result from an earlier test.
beforeEach(() => {
  clearSearchResultCache();
});

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe("TavilySearchAdapter", () => {
  it("returns real normalized results on success and marks status available", async () => {
    const fetcher: SearchFetcher = vi.fn(async () =>
      jsonResponse({
        results: [{ title: "Acme Co", url: "https://acme.example.com", content: "An alternative tool.", published_date: "2026-01-01" }],
      }),
    );
    const adapter = new TavilySearchAdapter("key", { fetcher });
    const results = await adapter.search("invoicing alternative");
    expect(results).toEqual([
      {
        title: "Acme Co",
        url: "https://acme.example.com",
        snippet: "An alternative tool.",
        provider: "tavily",
        query: "invoicing alternative",
        discoveredAt: expect.any(String),
      },
    ]);
    expect(adapter.status()).toBe("available");
  });

  it("classifies HTTP 429 as quota_exhausted, not a generic failure", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({ error: "rate limited" }, 429));
    const adapter = new TavilySearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "quota_exhausted" });
    expect(adapter.status()).toBe("quota_exhausted");
  });

  it("classifies HTTP 500 as temporarily_unavailable", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({}, 500));
    const adapter = new TavilySearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toBeInstanceOf(SearchProviderApiError);
    expect(adapter.status()).toBe("temporarily_unavailable");
  });

  it("throws SearchProviderTimeoutError when the fetch aborts", async () => {
    const fetcher: SearchFetcher = vi.fn(async (_url, init) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    const adapter = new TavilySearchAdapter("key", { fetcher });
    await expect(adapter.search("q", { timeoutMs: 5 })).rejects.toBeInstanceOf(SearchProviderTimeoutError);
  });

  it("treats an unparseable response body as invalid_response, not a crash", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    })) as unknown as SearchFetcher;
    const adapter = new TavilySearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "invalid_response" });
  });
});

describe("SearXNGSearchAdapter", () => {
  it("queries {baseUrl}/search with format=json and returns normalized results", async () => {
    let capturedUrl: string | null = null;
    const fetcher: SearchFetcher = vi.fn(async (url) => {
      capturedUrl = url;
      return jsonResponse({ results: [{ title: "Beta Inc", url: "https://beta.example.com", content: "Another tool." }] });
    });
    const adapter = new SearXNGSearchAdapter("https://searx.internal.example.com", { fetcher });
    const results = await adapter.search("invoicing alternative");
    expect(capturedUrl).toContain("/search?");
    expect(capturedUrl).toContain("format=json");
    expect(results[0]).toMatchObject({ title: "Beta Inc", url: "https://beta.example.com", provider: "searxng" });
  });

  it("sends the configured secret as an X-SearXNG-Secret header when set", async () => {
    let capturedHeaders: Record<string, string> | null = null;
    const fetcher: SearchFetcher = vi.fn(async (_url, init) => {
      capturedHeaders = init.headers;
      return jsonResponse({ results: [] });
    });
    const adapter = new SearXNGSearchAdapter("https://searx.internal.example.com", { secretKey: "shh", fetcher });
    await adapter.search("q");
    expect(capturedHeaders?.["x-searxng-secret"]).toBe("shh");
  });

  it("classifies HTTP 403 (json format not enabled) as temporarily_unavailable with an explanatory message", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({}, 403));
    const adapter = new SearXNGSearchAdapter("https://searx.internal.example.com", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "temporarily_unavailable", status: 403 });
  });

  it("classifies HTTP 429 as quota_exhausted", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({}, 429));
    const adapter = new SearXNGSearchAdapter("https://searx.internal.example.com", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "quota_exhausted" });
  });
});

describe("ExaSearchAdapter", () => {
  it("returns real normalized results on success", async () => {
    const fetcher: SearchFetcher = vi.fn(async () =>
      jsonResponse({ results: [{ title: "Gamma LLC", url: "https://gamma.example.com", text: "A real competitor." }] }),
    );
    const adapter = new ExaSearchAdapter("key", { fetcher });
    const results = await adapter.search("invoicing alternative");
    expect(results[0]).toMatchObject({ title: "Gamma LLC", url: "https://gamma.example.com", snippet: "A real competitor.", provider: "exa" });
  });

  it("classifies HTTP 402 (credits/budget exhausted) as quota_exhausted", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({ error: "Payment Required" }, 402));
    const adapter = new ExaSearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "quota_exhausted", status: 402 });
  });

  it("classifies HTTP 429 as quota_exhausted", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({}, 429));
    const adapter = new ExaSearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "quota_exhausted" });
  });

  it("classifies HTTP 401 as temporarily_unavailable (invalid key is not a quota condition)", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({ error: "Unauthorized" }, 401));
    const adapter = new ExaSearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "temporarily_unavailable", status: 401 });
  });
});

describe("SerpApiSearchAdapter (legacy, retained)", () => {
  it("returns real normalized results from organic_results on success", async () => {
    const fetcher: SearchFetcher = vi.fn(async () =>
      jsonResponse({ organic_results: [{ title: "Delta Co", link: "https://delta.example.com", snippet: "A tool." }] }),
    );
    const adapter = new SerpApiSearchAdapter("key", { fetcher });
    const results = await adapter.search("invoicing alternative");
    expect(results[0]).toMatchObject({ title: "Delta Co", url: "https://delta.example.com", provider: "serpapi" });
  });

  it("classifies a 200 response with a top-level error field as temporarily_unavailable", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({ error: "Invalid API key" }, 200));
    const adapter = new SerpApiSearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "temporarily_unavailable" });
  });

  it("classifies HTTP 429 as quota_exhausted", async () => {
    const fetcher: SearchFetcher = vi.fn(async () => jsonResponse({}, 429));
    const adapter = new SerpApiSearchAdapter("key", { fetcher });
    await expect(adapter.search("q")).rejects.toMatchObject({ kind: "quota_exhausted" });
  });
});

describe("SearchProviderManager — fallback chain", () => {
  it("uses the primary provider's results when it succeeds, and records only one attempt", async () => {
    const primary = new TavilySearchAdapter("key", {
      fetcher: vi.fn(async () => jsonResponse({ results: [{ title: "A", url: "https://a.example.com", content: "x" }] })),
    });
    const fallback = new SerpApiSearchAdapter("key", {
      fetcher: vi.fn(async () => jsonResponse({ organic_results: [{ title: "B", link: "https://b.example.com" }] })),
    });
    const manager = new SearchProviderManager([primary, fallback]);
    const result = await manager.search("q");
    expect(result.providerUsed).toBe("tavily");
    expect(result.results).toHaveLength(1);
    expect(result.results[0].provider).toBe("tavily");
    expect(result.attempts).toEqual([{ provider: "tavily", outcome: "success" }]);
  });

  it("falls back to the next provider when the primary is quota-exhausted, and records both attempts", async () => {
    const primary = new TavilySearchAdapter("key", { fetcher: vi.fn(async () => jsonResponse({}, 429)) });
    const fallback = new SerpApiSearchAdapter("key", {
      fetcher: vi.fn(async () => jsonResponse({ organic_results: [{ title: "B", link: "https://b.example.com" }] })),
    });
    const manager = new SearchProviderManager([primary, fallback]);
    const result = await manager.search("q");
    expect(result.providerUsed).toBe("serpapi");
    expect(result.results[0].provider).toBe("serpapi");
    expect(result.attempts).toEqual([
      { provider: "tavily", outcome: "quota_exhausted", message: expect.any(String) },
      { provider: "serpapi", outcome: "success" },
    ]);
  });

  it("falls back when the primary is temporarily unavailable (network/5xx)", async () => {
    const primary = new TavilySearchAdapter("key", { fetcher: vi.fn(async () => jsonResponse({}, 503)) });
    const fallback = new SerpApiSearchAdapter("key", {
      fetcher: vi.fn(async () => jsonResponse({ organic_results: [{ title: "B", link: "https://b.example.com" }] })),
    });
    const manager = new SearchProviderManager([primary, fallback]);
    const result = await manager.search("q");
    expect(result.providerUsed).toBe("serpapi");
  });

  it("skips a not-configured provider without attempting a real call, and tries the next one", async () => {
    const notConfigured = new NotConfiguredSearchProvider("tavily");
    const fallback = new SerpApiSearchAdapter("key", {
      fetcher: vi.fn(async () => jsonResponse({ organic_results: [{ title: "B", link: "https://b.example.com" }] })),
    });
    const manager = new SearchProviderManager([notConfigured, fallback]);
    const result = await manager.search("q");
    expect(result.attempts[0]).toEqual({ provider: "tavily", outcome: "not_configured" });
    expect(result.providerUsed).toBe("serpapi");
  });

  it("is bounded: when every provider fails, it returns an empty result rather than retrying indefinitely", async () => {
    const a = new TavilySearchAdapter("key", { fetcher: vi.fn(async () => jsonResponse({}, 500)) });
    const b = new ExaSearchAdapter("key", { fetcher: vi.fn(async () => jsonResponse({}, 500)) });
    const manager = new SearchProviderManager([a, b]);
    const result = await manager.search("q");
    expect(result.providerUsed).toBeNull();
    expect(result.results).toEqual([]);
    expect(result.attempts).toHaveLength(2);
  });

  it("statuses() reports each provider's real current status for the UI", async () => {
    const ok = new TavilySearchAdapter("key", { fetcher: vi.fn(async () => jsonResponse({ results: [] })) });
    const notConfigured = new NotConfiguredSearchProvider("exa");
    const manager = new SearchProviderManager([ok, notConfigured]);
    await manager.search("q");
    expect(manager.statuses()).toEqual([
      { provider: "tavily", status: "available" },
      { provider: "exa", status: "not_configured" },
    ]);
  });
});
