import type {
  ConnectorConfig,
  ConnectorDiscoveryResult,
  DiscoveredOrganization,
  SourceConnector,
} from "./types.js";
import { SlidingWindowRateLimiter } from "./rateLimiter.js";
import { classifySourceUrl, pickOfficialWebsiteCandidate, candidateDispositionFor } from "../lib/sourceClassification.js";
import { searchCacheKey, getCachedSearchResult, setCachedSearchResult } from "../lib/searchResultCache.js";

/**
 * SourceConnector backed by Tavily's official Search API
 * (https://docs.tavily.com/documentation/api-reference/endpoint/search),
 * added in Sprint 1.1 ("Restore Reliable Live Company Discovery") as a
 * SECOND real, working company-discovery provider alongside
 * PublicDirectoryConnector (Overpass/OpenStreetMap) and GoogleSearchConnector
 * (Google Programmable Search) — not a redesign of either, the same
 * SourceConnector shape both already implement, registered the same way in
 * connectors/registry.ts.
 *
 * WHY THIS WAS ADDED: this sprint's live diagnosis found Overpass's three
 * configured public mirrors all unreachable/rejecting in this environment
 * (see docs/OVERPASS_DIAGNOSIS note in the sprint handback) and this
 * environment's configured GOOGLE_SEARCH_API_KEY returning a live HTTP 403
 * PERMISSION_DENIED ("This project does not have access to Custom Search
 * JSON API") — a Google Cloud Console project-configuration issue outside
 * this codebase's control, not something retrying or changing request shape
 * fixes. TAVILY_API_KEY, by contrast, was confirmed live and working (a real
 * authorized test call returned HTTP 200 with real results) — see
 * searchProviderManager.ts's TavilySearchAdapter, which already proves this
 * exact API contract/response shape live for the same key, for a different
 * feature (competitor auto-discovery). This connector is a thin, honest
 * re-application of that same proven contract to company discovery, reusing
 * the identical request/response shape rather than inventing a new one.
 *
 * Reads TAVILY_API_KEY directly from process.env, same self-contained
 * convention as GoogleSearchConnector/OverpassDirectoryApiClient/
 * ApolloConnector (this package cannot import apps/api's env.ts). Missing key
 * means NotConfiguredError — never a fabricated search result.
 */

export class NotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

export class RateLimitedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitedError";
  }
}

export class MalformedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedResponseError";
  }
}

export interface TavilySearchConnectorInput {
  /** Free-text query, e.g. "Austin Texas independent restaurants official website". */
  query: string;
  limit?: number;
}

interface TavilyResultItem {
  title?: string;
  url?: string;
  content?: string;
}
interface TavilyResponseBody {
  results?: TavilyResultItem[];
}

const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const FETCH_TIMEOUT_MS = 15_000;

/**
 * Real SourceConnector for Tavily Search. `fetchImpl` and `clock` are
 * injectable for tests, same convention as `GoogleSearchConnector`.
 */
export class TavilySearchConnector implements SourceConnector {
  readonly id = "tavily-search";
  readonly type = "licensed_api" as const;
  readonly termsNote =
    "Official Tavily Search API (api.tavily.com/search), Bearer-token authenticated. Tavily's free " +
    "tier has a monthly credit cap; this connector reports rate_limited on HTTP 429/434 rather than " +
    "retrying blindly or falling back to scraping a search results page directly. Use case is the " +
    "same narrow scope as GoogleSearchConnector: finding a company's official website/public presence " +
    "from a name or keyword query, nothing more.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(
    private readonly apiKey: string | null = process.env.TAVILY_API_KEY ?? null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("tavily-search connector is disabled for this tenant");
    }
    if (!this.apiKey) {
      throw new NotConfiguredError(
        "Tavily is not configured (TAVILY_API_KEY is unset in this environment). Refusing to " +
          "fabricate a search result.",
      );
    }

    const parsed = parseInput(input);
    const maxResults = Math.min(Math.max(parsed.limit ?? 5, 1), 20);

    // Credit-saving cache (searchResultCache.ts): an identical query run
    // again within the TTL window — a common demo/test pattern — reuses the
    // prior real result instead of spending another Tavily credit. A cache
    // hit also skips the rate limiter entirely, since no real call is made.
    const cacheKey = searchCacheKey(this.id, parsed.query, maxResults);
    const cached = getCachedSearchResult<ConnectorDiscoveryResult>(cacheKey);
    if (cached) return cached;

    const limiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute || this.defaultRateLimitPerMinute);
    await limiter.acquire(this.clock);

    let res: Response;
    try {
      res = await this.fetchImpl(TAVILY_SEARCH_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ query: parsed.query, max_results: maxResults, search_depth: "basic" }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Tavily search request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status === 429 || res.status === 434) {
      throw new RateLimitedError(`Tavily rate/quota limit exceeded (HTTP ${res.status}).`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Tavily authentication failed (HTTP ${res.status}) — the configured TAVILY_API_KEY is invalid.`);
    }

    let body: TavilyResponseBody;
    try {
      body = (await res.json()) as TavilyResponseBody;
    } catch (err) {
      throw new MalformedResponseError(
        `Could not parse Tavily response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new Error(`Tavily search request failed (HTTP ${res.status}).`);
    }

    const now = new Date().toISOString();

    // Pass 1: classify every result's URL. A directory/social-profile/
    // article/search-result URL's hostname is real discovery evidence that
    // the organization exists, but it is NEVER auto-promoted to be the
    // organization's own domain (see sourceClassification.ts's doc comment —
    // this is the exact root cause of the live "Intero Restaurant" bug,
    // where a Yelp listing URL became the restaurant's recorded domain).
    const items = (body.results ?? []).filter(
      (item): item is TavilyResultItem & { url: string } => !!item && typeof item.url === "string" && item.url.length > 0,
    );
    const classifiedItems = items.map((item) => {
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
      const classification = classifySourceUrl(item.url, title);
      return { item, title, classification };
    });

    const organizations: DiscoveredOrganization[] = [];
    let rejectedCount = 0;
    for (const { item, title, classification } of classifiedItems) {
      // P0 fix (Sprint 1.4): classification was previously computed and then
      // ignored — EVERY result became a DiscoveredOrganization regardless of
      // classification, which is the confirmed root cause of Wikipedia
      // pages, ranking articles and PDF downloads surfacing as "discovered
      // organizations". A result classified 'reject' (article/listicle,
      // raw search-results page, downloadable document) is real discovery
      // noise, never a candidate organization — it is dropped here, not
      // merely unlabeled.
      const disposition = candidateDispositionFor(classification.classification);
      if (disposition === "reject") {
        rejectedCount += 1;
        continue;
      }

      const isOfficialCandidate = classification.classification === "unknown" || classification.classification === "official_website";
      let domain: string | undefined = isOfficialCandidate ? extractDomain(item.url) : undefined;
      let resolvedVia: "direct" | "independent_supporting_evidence" | "unavailable" = domain
        ? "direct"
        : "unavailable";

      if (!domain && title) {
        // Not itself an official-site candidate (e.g. a Yelp listing) — look
        // for INDEPENDENT SUPPORTING EVIDENCE elsewhere in this same batch:
        // another result for (plausibly) the same organization whose own URL
        // isn't a known directory/social/article host and shares a name
        // token with this one. Never fabricates a domain — only ever reuses
        // a domain some other real search result actually returned.
        const otherCandidates = classifiedItems
          .filter((c) => c.item.url !== item.url)
          .map((c) => ({ url: c.item.url, hostname: classifySourceUrl(c.item.url).hostname, classification: c.classification.classification }));
        const picked = pickOfficialWebsiteCandidate(title, otherCandidates);
        if (picked) {
          domain = picked.hostname;
          resolvedVia = "independent_supporting_evidence";
        }
      }

      organizations.push({
        name: title ?? classification.hostname ?? item.url,
        domain,
        sourceUrl: item.url,
        discoveredAt: now,
        rawMetadata: {
          source: "tavily",
          sourceProvider: "tavily-search",
          query: parsed.query,
          snippet: typeof item.content === "string" ? item.content : undefined,
          sourceUrlClassification: classification.classification,
          sourceUrlClassificationReason: classification.reason,
          officialWebsiteResolution: resolvedVia,
          // 'needs_review' (directory_listing/social_profile) surfaces as a
          // real candidate but flagged for manual confirmation rather than
          // silently trusted — discoveryRun.ts's persistence layer reads
          // this to set the new discovered_organizations row's status.
          candidateDisposition: disposition,
        },
      });
    }

    // Company/website discovery only — Tavily's search API never returns
    // named contacts.
    const result: ConnectorDiscoveryResult = { organizations, contacts: {} };
    setCachedSearchResult(cacheKey, result);
    return result;
  }
}

function extractDomain(url: string): string | undefined {
  try {
    const u = new URL(url.startsWith("http") ? url : `https://${url}`);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function parseInput(input: unknown): TavilySearchConnectorInput {
  if (
    input &&
    typeof input === "object" &&
    typeof (input as Record<string, unknown>).query === "string" &&
    (input as Record<string, unknown>).query
  ) {
    const obj = input as Record<string, unknown>;
    return {
      query: obj.query as string,
      limit: typeof obj.limit === "number" ? obj.limit : undefined,
    };
  }
  throw new Error("tavily-search connector expects { query: string, limit?: number }");
}
