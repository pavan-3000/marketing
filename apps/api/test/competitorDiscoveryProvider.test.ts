import { describe, it, expect, beforeEach } from "vitest";
import { discoverCompetitorCandidates, buildDiscoveryQueries } from "../src/lib/competitorDiscoveryProvider.js";
import {
  SearchProviderManager,
  TavilySearchAdapter,
  SerpApiSearchAdapter,
  NotConfiguredSearchProvider,
  type SearchFetcher,
} from "../src/lib/searchProviderManager.js";
import type { BusinessProfile } from "../src/lib/competitorRelevanceScoring.js";
import { Crawl4AIUnreachableError } from "../src/lib/crawl4aiClient.js";
import { clearSearchResultCache } from "@devlaunch/agent-sdk";

// searchResultCache.ts is a shared, process-level credit-saving cache —
// several tests below reuse the same query string against providers
// expecting a different outcome, which a stale cache entry would shadow.
beforeEach(() => {
  clearSearchResultCache();
});

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function crmProfile(overrides: Partial<BusinessProfile> = {}): BusinessProfile {
  return {
    domain: "example.com",
    companyName: "Acme CRM",
    industry: "SaaS / Software",
    productsServices: ["CRM software", "sales pipeline tracking"],
    valuePropositions: ["we help small sales teams close more deals"],
    targetAudienceSignals: ["small sales teams"],
    geographies: ["United States"],
    segments: ["Small & Medium Business"],
    ...overrides,
  };
}

/** A page whose crawled homepage text plausibly matches crmProfile — used as the "pass" fixture. */
const PLAUSIBLE_CRM_HTML =
  "<html><body><p>We help small sales teams close more deals with our CRM software and sales pipeline tracking, built for small sales teams across the United States.</p></body></html>";

function fakeFetchPage(html: string, statusCode = 200) {
  return async () => ({ url: "https://candidate.example", statusCode, html, title: "Candidate" });
}

describe("buildDiscoveryQueries (business-aware query generation)", () => {
  it("builds queries from real assembled business context, skipping templates whose field is missing", () => {
    const queries = buildDiscoveryQueries(crmProfile());
    const types = queries.map((q) => q.type);
    expect(types).toEqual(
      expect.arrayContaining([
        "direct_competitors",
        "similar_products_services",
        "alternative_solutions",
        "same_audience_companies",
        "same_geography_competitors",
        "recognized_industry_players",
      ]),
    );
    for (const q of queries) {
      expect(q.query.split(/\s+/).length).toBeGreaterThan(1);
    }
    // Never a single bare keyword query — always a real phrase/template.
    expect(queries.some((q) => q.query.includes("CRM software") || q.query.includes("sales pipeline tracking"))).toBe(
      true,
    );
  });

  it("never fabricates a fake industry/geography/company name — skips templates whose required field is absent", () => {
    const sparse: BusinessProfile = {
      domain: "example.com",
      companyName: null,
      industry: null,
      productsServices: ["widgets"],
      valuePropositions: [],
      targetAudienceSignals: [],
      geographies: [],
      segments: [],
    };
    const queries = buildDiscoveryQueries(sparse);
    const types = queries.map((q) => q.type);
    expect(types).not.toContain("alternative_solutions");
    expect(types).not.toContain("same_audience_companies");
    expect(types).not.toContain("same_geography_competitors");
    expect(types).not.toContain("recognized_industry_players");
    expect(types).toContain("direct_competitors");
  });

  it("Competitor Intelligence presets: a rich profile can genuinely support many real queries (uncapped here — capping now happens at the preset layer in discoverCompetitorCandidates, not inside this function, so Deep Research's 10-15 query cap has real profile-derived queries to draw from)", () => {
    const queries = buildDiscoveryQueries(crmProfile({ productsServices: Array.from({ length: 20 }, (_, i) => `term number ${i}`) }));
    // Every extra phrase becomes its own real "additional_product_competitors"
    // query — never a fabricated one — so a rich profile supports well more
    // than Deep Research's 15-query cap, which is applied by the caller.
    expect(queries.length).toBeGreaterThan(15);
    expect(queries.every((q) => q.query.trim().length > 0)).toBe(true);
  });

  it("never duplicates the same real query twice even when two fields overlap", () => {
    const queries = buildDiscoveryQueries(crmProfile({ productsServices: ["CRM software", "CRM software"] }));
    const normalized = queries.map((q) => q.query.toLowerCase());
    expect(new Set(normalized).size).toBe(normalized.length);
  });
});

describe("discoverCompetitorCandidates (relevance scoring + crawl verification)", () => {
  it("returns configured: false and no candidates when every provider is unconfigured", async () => {
    const manager = new SearchProviderManager([
      new NotConfiguredSearchProvider("tavily"),
      new NotConfiguredSearchProvider("serpapi"),
    ]);

    const result = await discoverCompetitorCandidates({ profile: crmProfile(), manager });

    expect(result.configured).toBe(false);
    expect(result.candidates).toEqual([]);
    expect(result.message).toMatch(/at least one configured search provider/i);
  });

  it("returns an honest empty result when no usable business-context signal is available, even if configured", async () => {
    const manager = new SearchProviderManager([
      new TavilySearchAdapter("key", { fetcher: (async () => jsonResponse({ results: [] })) as unknown as SearchFetcher }),
    ]);

    const result = await discoverCompetitorCandidates({
      profile: {
        domain: "example.com",
        companyName: null,
        industry: null,
        productsServices: [],
        valuePropositions: [],
        targetAudienceSignals: [],
        geographies: [],
        segments: [],
      },
      manager,
    });

    expect(result.configured).toBe(true);
    expect(result.candidates).toEqual([]);
    expect(result.message).toMatch(/run a growth analysis/i);
  });

  it("rejects a job-board-domain, forum, wiki, and listicle result pre-crawl, and promotes a plausible same-category business to strong/possible after crawl verification", async () => {
    const fetcher: SearchFetcher = (async () =>
      jsonResponse({
        results: [
          { title: "CRM Specialist - Now Hiring", url: "https://indeed.com/job/123", content: "Apply now! Job description: ..." },
          { title: "CRM (software)", url: "https://wikipedia.org/wiki/CRM", content: "Customer relationship management is..." },
          { title: "10 Best CRM Tips", url: "https://randomblog.example/10-best-crm-tips", content: "Top 10 ways to use CRM." },
          { title: "r/sales CRM discussion", url: "https://reddit.com/r/sales/crm", content: "posted by u/salesguy" },
          { title: "BrightDesk CRM", url: "https://brightdesk-crm.example", content: "CRM software for small sales teams." },
        ],
      })) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(result.configured).toBe(true);
    const rejectedDomains = result.rejected.map((c) => c.domain);
    expect(rejectedDomains).toContain("indeed.com");
    expect(rejectedDomains).toContain("wikipedia.org");
    expect(rejectedDomains).toContain("reddit.com");
    expect(rejectedDomains).toContain("randomblog.example");
    for (const r of result.rejected) {
      expect(r.verificationStatus).toBe("unverified");
      expect(r.relevanceScore).toBeNull();
      expect(r.reasons.length).toBeGreaterThan(0);
    }

    const plausible = result.candidates.find((c) => c.domain === "brightdesk-crm.example");
    expect(plausible).toBeDefined();
    expect(plausible!.verificationStatus).toBe("verified");
    expect(plausible!.relevanceScore).not.toBeNull();
    expect(["strong", "possible"]).toContain(plausible!.classification);
    expect(plausible!.extractedDescription).toBeTruthy();
    expect(plausible!.reasons.some((r) => /product|service/i.test(r))).toBe(true);
  });

  it("marks a candidate unverified (not dropped, not falsely verified) when the crawl fails", async () => {
    const fetcher: SearchFetcher = (async () =>
      jsonResponse({
        results: [{ title: "Acme CRM Alternative", url: "https://unreachable-crm.example", content: "A CRM alternative." }],
      })) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);

    const failingFetchPage = async () => {
      throw new Crawl4AIUnreachableError("http://crawl4ai", new Error("connection refused"));
    };

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      fetchPage: failingFetchPage as never,
    });

    const candidate = result.candidates.find((c) => c.domain === "unreachable-crm.example");
    expect(candidate).toBeDefined();
    expect(candidate!.verificationStatus).toBe("unverified");
    expect(candidate!.classification).toBe("unverified");
    expect(candidate!.relevanceScore).toBeNull();
    expect(candidate!.reasons[0]).toMatch(/crawl failed/i);
    expect(result.unverified.map((c) => c.domain)).toContain("unreachable-crm.example");
  });

  it("deduplicates a domain seen across multiple queries, keeping only the first occurrence", async () => {
    let call = 0;
    const fetcher: SearchFetcher = (async () => {
      call += 1;
      return jsonResponse({
        results: [{ title: `Match ${call}`, url: "https://brightdesk-crm.example", content: "same domain again" }],
      });
    }) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    const matches = result.candidates.filter((c) => c.domain === "brightdesk-crm.example");
    expect(matches).toHaveLength(1);
    expect(matches[0].title).toBe("Match 1");
  });

  it("falls back to the next provider when the primary is unavailable, and labels candidates with the fallback provider's name", async () => {
    const primary = new TavilySearchAdapter("key", {
      fetcher: (async () => jsonResponse({}, 500)) as unknown as SearchFetcher,
    });
    const fallback = new SerpApiSearchAdapter("key", {
      fetcher: (async () =>
        jsonResponse({
          organic_results: [{ title: "BrightDesk CRM", link: "https://brightdesk-crm.example", snippet: "A CRM competitor." }],
        })) as unknown as SearchFetcher,
    });
    const manager = new SearchProviderManager([primary, fallback]);

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    const candidate = result.candidates.find((c) => c.domain === "brightdesk-crm.example");
    expect(candidate?.provider).toBe("serpapi");
  });

  it("caps the verified-relevant list at a sensible size even when many candidates score well", async () => {
    const manyResults = Array.from({ length: 15 }, (_, i) => ({
      title: `CRM Co ${i}`,
      url: `https://crm-co-${i}.example`,
      content: "CRM software for small sales teams in the United States.",
    }));
    const fetcher: SearchFetcher = (async () => jsonResponse({ results: manyResults })) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(result.verifiedRelevant.length).toBeLessThanOrEqual(10);
    expect(result.verifiedRelevant.length).toBeGreaterThan(0);
  });
});

describe("discoverCompetitorCandidates — Competitor Intelligence performance presets", () => {
  function manyResultsFetcher(count: number): SearchFetcher {
    const results = Array.from({ length: count }, (_, i) => ({
      title: `CRM Co ${i}`,
      url: `https://crm-co-${i}.example`,
      content: "CRM software for small sales teams in the United States.",
    }));
    return (async () => jsonResponse({ results })) as unknown as SearchFetcher;
  }

  it("defaults to the 'balanced' preset when none is given, and reports it in progress", async () => {
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher: manyResultsFetcher(15) })]);
    const result = await discoverCompetitorCandidates({ profile: crmProfile(), manager, fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never });
    expect(result.progress.preset).toBe("balanced");
    expect(result.progress.candidatesCrawled).toBeLessThanOrEqual(10);
  });

  it("Quick Scan: crawls at most 5 candidates and plans at most 3 queries", async () => {
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher: manyResultsFetcher(15) })]);
    let crawlCount = 0;
    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      preset: "quick",
      fetchPage: (async (url: string) => {
        crawlCount += 1;
        return { url, statusCode: 200, html: PLAUSIBLE_CRM_HTML, title: "Candidate" };
      }) as never,
    });

    expect(result.progress.preset).toBe("quick");
    expect(result.progress.queriesRun).toBeLessThanOrEqual(3);
    expect(result.progress.candidatesCrawled).toBeLessThanOrEqual(5);
    expect(crawlCount).toBeLessThanOrEqual(5);
  });

  it("Incremental: the smallest preset, and stops issuing more search queries once enough raw candidates survive dedup for one query — never waits for every planned query to finish", async () => {
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher: manyResultsFetcher(15) })]);
    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      preset: "incremental",
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(result.progress.preset).toBe("incremental");
    // 15 results on the very first query already exceed incremental's
    // maxCandidatesToCrawl (4) — the query loop should break after that
    // one query rather than running all 3 planned queries.
    expect(result.progress.queriesRun).toBe(1);
    expect(result.progress.candidatesCrawled).toBeLessThanOrEqual(4);
    expect(result.verifiedRelevant.length).toBeLessThanOrEqual(2);
  });

  it("calls onQueryComplete after each real search query — the heartbeat signal a caller bumps a liveness column with", async () => {
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher: manyResultsFetcher(1) })]);
    const richProfile = crmProfile({ productsServices: Array.from({ length: 10 }, (_, i) => `product number ${i}`) });
    let calls = 0;
    const result = await discoverCompetitorCandidates({
      profile: richProfile,
      manager,
      preset: "quick",
      onQueryComplete: () => {
        calls += 1;
      },
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(calls).toBe(result.progress.queriesRun);
    expect(calls).toBeGreaterThan(0);
  });

  it("Deep Research: crawls up to 20 candidates and plans up to 15 queries (never more than what the profile genuinely supports)", async () => {
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher: manyResultsFetcher(25) })]);
    const richProfile = crmProfile({ productsServices: Array.from({ length: 20 }, (_, i) => `product number ${i}`) });

    const result = await discoverCompetitorCandidates({
      profile: richProfile,
      manager,
      preset: "deep",
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(result.progress.preset).toBe("deep");
    expect(result.progress.queriesRun).toBeLessThanOrEqual(15);
    expect(result.progress.candidatesCrawled).toBeLessThanOrEqual(20);
  });

  it("reports real, non-fabricated progress counters — never claims more work than was actually done", async () => {
    const fetcher: SearchFetcher = (async () =>
      jsonResponse({
        results: [
          { title: "Indeed job posting", url: "https://indeed.com/job/1", content: "Apply now" },
          { title: "BrightDesk CRM", url: "https://brightdesk-crm.example", content: "CRM software for small sales teams." },
        ],
      })) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);

    const result = await discoverCompetitorCandidates({
      profile: crmProfile(),
      manager,
      preset: "quick",
      fetchPage: fakeFetchPage(PLAUSIBLE_CRM_HTML) as never,
    });

    expect(result.progress.candidatesFound).toBe(2); // both raw search results, including the one later rejected
    expect(result.progress.candidatesCrawled).toBe(1); // indeed.com rejected pre-crawl, never actually crawled
    expect(result.progress.pagesCrawled).toBe(1);
    expect(result.progress.keywordsExtracted).toBeGreaterThanOrEqual(0);
  });

  it("dedupes a candidate crawl across two separate discovery runs within the cache TTL — the second run reuses the real first crawl instead of crawling again", async () => {
    const fetcher: SearchFetcher = (async () =>
      jsonResponse({ results: [{ title: "BrightDesk CRM", url: "https://brightdesk-crm.example", content: "CRM software." }] })) as unknown as SearchFetcher;
    const manager = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);
    let crawlCount = 0;
    const fetchPage = (async (url: string) => {
      crawlCount += 1;
      return { url, statusCode: 200, html: PLAUSIBLE_CRM_HTML, title: "Candidate" };
    }) as never;

    await discoverCompetitorCandidates({ profile: crmProfile(), manager, fetchPage });
    // A second, separate discovery run — a different SearchProviderManager
    // instance/fetcher call count, same real candidate domain.
    const manager2 = new SearchProviderManager([new TavilySearchAdapter("key", { fetcher })]);
    await discoverCompetitorCandidates({ profile: crmProfile(), manager: manager2, fetchPage });

    expect(crawlCount).toBe(1); // second run's crawl was served from the dedup cache
  });
});
