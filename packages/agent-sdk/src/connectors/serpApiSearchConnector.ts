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
 * SourceConnector backed by SerpApi's Google Search API
 * (https://serpapi.com/search-api), added to extend Prospect Discovery's
 * `licensed_api` provider set. A real, working SerpApi adapter
 * (SerpApiSearchAdapter) already exists in
 * apps/api/src/lib/searchProviderManager.ts for Competitor Discovery /
 * Buying-Intent Signals — this connector is NOT an import of that class
 * (see exaSearchConnector.ts's header comment for why: packages/agent-sdk
 * is a dependency OF apps/api, so the reverse import direction is
 * unsupported). Same self-contained convention as every other connector in
 * this directory: a real client built against SerpApi's own documented
 * request/response shape, matching the exact contract
 * searchProviderManager.ts's SerpApiSearchAdapter already uses.
 *
 * API shape: GET https://serpapi.com/search.json?engine=google&q=<query>
 * &num=<n>&api_key=<key>. Response { organic_results: [{ title, link,
 * snippet }], error?, search_metadata: { status } }. Errors: 429 rate
 * limit; `error` field or search_metadata.status === "Error" means the
 * request itself failed.
 *
 * Reads SERPAPI_API_KEY directly from process.env, same convention as
 * TavilySearchConnector/ExaSearchConnector. Missing key means
 * NotConfiguredError — never a fabricated result.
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

export interface SerpApiSearchConnectorInput {
  query: string;
  limit?: number;
}

interface SerpApiRawResult {
  title?: string;
  link?: string;
  snippet?: string;
}
interface SerpApiRawResponse {
  error?: string;
  search_metadata?: { status?: string };
  organic_results?: SerpApiRawResult[];
}

const SERPAPI_SEARCH_ENDPOINT = "https://serpapi.com/search.json";
const FETCH_TIMEOUT_MS = 15_000;

export class SerpApiSearchConnector implements SourceConnector {
  readonly id = "serpapi-search";
  readonly type = "licensed_api" as const;
  readonly termsNote =
    "SerpApi Google Search API (serpapi.com/search.json), api_key query-param authenticated. Legacy/" +
    "retained provider — reports rate_limited on HTTP 429 rather than retrying blindly. Use case is " +
    "the same narrow scope as TavilySearchConnector: finding a company's official website/public " +
    "presence from a name or keyword query, nothing more.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(
    private readonly apiKey: string | null = process.env.SERPAPI_API_KEY ?? null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("serpapi-search connector is disabled for this tenant");
    }
    if (!this.apiKey) {
      throw new NotConfiguredError(
        "SerpApi is not configured (SERPAPI_API_KEY is unset in this environment). Refusing to fabricate a search result.",
      );
    }

    const parsed = parseInput(input);
    const maxResults = Math.min(Math.max(parsed.limit ?? 5, 1), 20);

    const cacheKey = searchCacheKey(this.id, parsed.query, maxResults);
    const cached = getCachedSearchResult<ConnectorDiscoveryResult>(cacheKey);
    if (cached) return cached;

    const limiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute || this.defaultRateLimitPerMinute);
    await limiter.acquire(this.clock);

    const url = new URL(SERPAPI_SEARCH_ENDPOINT);
    url.searchParams.set("engine", "google");
    url.searchParams.set("q", parsed.query);
    url.searchParams.set("num", String(maxResults));
    url.searchParams.set("api_key", this.apiKey);

    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method: "GET",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`SerpApi search request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status === 429) {
      throw new RateLimitedError("SerpApi rate limit exceeded (HTTP 429).");
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`SerpApi authentication failed (HTTP ${res.status}) — the configured SERPAPI_API_KEY is invalid.`);
    }

    let body: SerpApiRawResponse | null;
    try {
      body = (await res.json()) as SerpApiRawResponse;
    } catch (err) {
      throw new MalformedResponseError(
        `Could not parse SerpApi response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok || body?.error || body?.search_metadata?.status === "Error") {
      throw new Error(body?.error ?? `SerpApi search request failed (HTTP ${res.status}).`);
    }

    const now = new Date().toISOString();

    const items = (body?.organic_results ?? []).filter(
      (item): item is SerpApiRawResult & { link: string } => !!item && typeof item.link === "string" && item.link.length > 0,
    );
    const classifiedItems = items.map((item) => {
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
      const classification = classifySourceUrl(item.link, title);
      return { item, title, classification };
    });

    const organizations: DiscoveredOrganization[] = [];
    for (const { item, title, classification } of classifiedItems) {
      const disposition = candidateDispositionFor(classification.classification);
      if (disposition === "reject") continue;

      const isOfficialCandidate = classification.classification === "unknown" || classification.classification === "official_website";
      let domain: string | undefined = isOfficialCandidate ? extractDomain(item.link) : undefined;
      let resolvedVia: "direct" | "independent_supporting_evidence" | "unavailable" = domain
        ? "direct"
        : "unavailable";

      if (!domain && title) {
        const otherCandidates = classifiedItems
          .filter((c) => c.item.link !== item.link)
          .map((c) => ({ url: c.item.link, hostname: classifySourceUrl(c.item.link).hostname, classification: c.classification.classification }));
        const picked = pickOfficialWebsiteCandidate(title, otherCandidates);
        if (picked) {
          domain = picked.hostname;
          resolvedVia = "independent_supporting_evidence";
        }
      }

      organizations.push({
        name: title ?? classification.hostname ?? item.link,
        domain,
        sourceUrl: item.link,
        discoveredAt: now,
        rawMetadata: {
          source: "serpapi",
          sourceProvider: "serpapi-search",
          query: parsed.query,
          snippet: typeof item.snippet === "string" ? item.snippet : undefined,
          sourceUrlClassification: classification.classification,
          sourceUrlClassificationReason: classification.reason,
          officialWebsiteResolution: resolvedVia,
          candidateDisposition: disposition,
        },
      });
    }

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

function parseInput(input: unknown): SerpApiSearchConnectorInput {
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
  throw new Error("serpapi-search connector expects { query: string, limit?: number }");
}
