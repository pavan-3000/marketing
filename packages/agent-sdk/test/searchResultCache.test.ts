import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  searchCacheKey,
  getCachedSearchResult,
  setCachedSearchResult,
  clearSearchResultCache,
} from "../src/lib/searchResultCache.js";

beforeEach(() => {
  clearSearchResultCache();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("searchResultCache", () => {
  it("returns null on a cold cache", () => {
    expect(getCachedSearchResult(searchCacheKey("tavily", "acme crm competitors"))).toBeNull();
  });

  it("returns the cached value for an identical (provider, query, maxResults) key", () => {
    const key = searchCacheKey("tavily", "acme crm competitors", 5);
    setCachedSearchResult(key, [{ title: "x" }]);
    expect(getCachedSearchResult(key)).toEqual([{ title: "x" }]);
  });

  it("treats query text case/whitespace-insensitively (same real search, same credit saved)", () => {
    setCachedSearchResult(searchCacheKey("tavily", "Acme CRM Competitors"), ["a"]);
    expect(getCachedSearchResult(searchCacheKey("tavily", "  acme crm competitors  "))).toEqual(["a"]);
  });

  it("never collides across providers or maxResults for the same query text", () => {
    setCachedSearchResult(searchCacheKey("tavily", "acme", 5), ["tavily-5"]);
    expect(getCachedSearchResult(searchCacheKey("serper", "acme", 5))).toBeNull();
    expect(getCachedSearchResult(searchCacheKey("tavily", "acme", 10))).toBeNull();
  });

  it("expires an entry after its TTL, falling through to a real call again", () => {
    const key = searchCacheKey("tavily", "acme");
    setCachedSearchResult(key, ["fresh"], 1000);
    expect(getCachedSearchResult(key)).toEqual(["fresh"]);
    vi.advanceTimersByTime(1001);
    expect(getCachedSearchResult(key)).toBeNull();
  });
});
