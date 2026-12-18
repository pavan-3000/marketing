/**
 * searchResultCache.ts — a small, shared, in-process TTL cache for web-
 * search-provider results (Tavily today; any future provider can reuse it).
 *
 * WHY: this codebase has three independent real Tavily clients —
 * apps/api/src/lib/searchProviderManager.ts's TavilySearchAdapter (competitor
 * auto-discovery), apps/api/src/lib/webSearchProvider.ts's
 * TavilySearchProvider (the agent platform's generic web-search tool), and
 * this package's own TavilySearchConnector (company/prospect discovery) —
 * each a genuinely different feature, so they were never unified into one
 * client. But all three hit the same metered, credit-based Tavily API, and
 * in practice a demo/test environment re-runs the exact same query many
 * times in a short window (re-clicking "Discover competitors", re-triggering
 * discovery for the same ICP, re-running the same agent prompt) — each
 * re-run was spending a fresh Tavily credit for an answer that hadn't
 * changed. This cache sits in front of the real HTTP call in all three
 * clients: an identical (provider, query, maxResults) lookup within TTL_MS
 * returns the prior real result instead of making a new paid call. It is
 * deliberately per-process, in-memory only (a plain Map) — it does not need
 * to survive a restart or be shared across replicas to meaningfully cut
 * credit usage for the common "someone just re-ran the same thing" case,
 * and keeping it this simple avoids adding Redis as a new dependency for
 * what is fundamentally a cost-control nicety, not a correctness
 * requirement (a cache miss always falls through to the real API call).
 */

export interface SearchCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours — long enough to absorb repeated demo re-runs, short enough that results don't go stale for a feature whose whole point is "current" web information.

const store = new Map<string, SearchCacheEntry<unknown>>();

export function searchCacheKey(provider: string, query: string, maxResults?: number): string {
  return `${provider}::${query.trim().toLowerCase()}::${maxResults ?? "default"}`;
}

/** Returns the cached value for this key, or null if absent/expired (an expired entry is also evicted). */
export function getCachedSearchResult<T>(key: string): T | null {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    store.delete(key);
    return null;
  }
  return entry.value as T;
}

export function setCachedSearchResult<T>(key: string, value: T, ttlMs: number = DEFAULT_TTL_MS): void {
  store.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/** Test-only — clears every cached entry so test suites stay isolated from each other. */
export function clearSearchResultCache(): void {
  store.clear();
}
