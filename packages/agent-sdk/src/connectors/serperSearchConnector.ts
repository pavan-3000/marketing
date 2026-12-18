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
 * SourceConnector backed by Serper's Google Search Results API
 * (https://google.serper.dev/search), added to extend Prospect Discovery's
 * `licensed_api` provider set. A real, working Serper HTTP client
 * (SerperSearchProvider) already exists in apps/api/src/lib/webSearchProvider.ts
 * for the agent platform's generic web-search tool — this connector is NOT a
 * second raw Serper HTTP client and NOT an import of that class (same
 * cross-package-direction constraint documented in
 * exaSearchConnector.ts's header comment: packages/agent-sdk is a dependency
 * OF apps/api, so importing apps/api/src/lib back into this package is
 * unsupported). Instead, this is a self-contained connector built against
 * the IDENTICAL confirmed request/response contract webSearchProvider.ts's
 * SerperSearchProvider already documents and uses — the one real
 * implementation of "how to call Serper" in this codebase is that file's
 * header comment citation; this connector re-applies the same contract to
 * company discovery, exactly the same relationship TavilySearchConnector
 * already has with searchProviderManager.ts's TavilySearchAdapter.
 *
 * API shape (POST https://google.serper.dev/search): auth via `X-API-KEY`
 * header, body { q, num }, response { organic: [{ title, link, snippet,
 * date? }] }. Errors: no documented error-body shape beyond HTTP status —
 * classified purely by status code (401/403 auth, 429 rate limit, 5xx
 * provider-side), same convention as webSearchProvider.ts's
 * SerperSearchProvider.
 *
 * Reads SERPER_API_KEY directly from process.env, same convention as
 * TavilySearchConnector/ExaSearchConnector/SerpApiSearchConnector. Missing
 * key means NotConfiguredError — never a fabricated result.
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

export interface SerperSearchConnectorInput {
  query: string;
  limit?: number;
}

interface SerperOrganicResult {
  title?: string;
  link?: string;
  snippet?: string;
}
interface SerperResponseBody {
  organic?: SerperOrganicResult[];
}

const SERPER_SEARCH_ENDPOINT = "https://google.serper.dev/search";
const FETCH_TIMEOUT_MS = 15_000;

export class SerperSearchConnector implements SourceConnector {
  readonly id = "serper-search";
  readonly type = "licensed_api" as const;
  readonly termsNote =
    "Serper Google Search Results API (google.serper.dev/search), X-API-KEY header authenticated. " +
    "Reports rate_limited on HTTP 429 rather than retrying blindly. Use case is the same narrow scope " +
    "as TavilySearchConnector: finding a company's official website/public presence from a name or " +
    "keyword query, nothing more.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(
    private readonly apiKey: string | null = process.env.SERPER_API_KEY ?? null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("serper-search connector is disabled for this tenant");
    }
    if (!this.apiKey) {
      throw new NotConfiguredError(
        "Serper is not configured (SERPER_API_KEY is unset in this environment). Refusing to fabricate a search result.",
      );
    }

    const parsed = parseInput(input);
    const maxResults = Math.min(Math.max(parsed.limit ?? 5, 1), 20);

    const cacheKey = searchCacheKey(this.id, parsed.query, maxResults);
    const cached = getCachedSearchResult<ConnectorDiscoveryResult>(cacheKey);
    if (cached) return cached;

    const limiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute || this.defaultRateLimitPerMinute);
    await limiter.acquire(this.clock);

    let res: Response;
    try {
      res = await this.fetchImpl(SERPER_SEARCH_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", "X-API-KEY": this.apiKey },
        body: JSON.stringify({ q: parsed.query, num: maxResults }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Serper search request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status === 429) {
      throw new RateLimitedError("Serper rate limit exceeded (HTTP 429).");
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Serper authentication failed (HTTP ${res.status}) — the configured SERPER_API_KEY is invalid.`);
    }

    let body: SerperResponseBody;
    try {
      body = (await res.json()) as SerperResponseBody;
    } catch (err) {
      throw new MalformedResponseError(
        `Could not parse Serper response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new Error(`Serper search request failed (HTTP ${res.status}).`);
    }

    const now = new Date().toISOString();

    const items = (body.organic ?? []).filter(
      (item): item is SerperOrganicResult & { link: string } => !!item && typeof item.link === "string" && item.link.length > 0,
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
          source: "serper",
          sourceProvider: "serper-search",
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

function parseInput(input: unknown): SerperSearchConnectorInput {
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
  throw new Error("serper-search connector expects { query: string, limit?: number }");
}
