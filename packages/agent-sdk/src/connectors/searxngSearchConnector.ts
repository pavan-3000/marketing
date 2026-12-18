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
 * SourceConnector backed by a self-hosted SearXNG metasearch instance
 * (https://docs.searxng.org/dev/search_api.html). Deliberately its OWN
 * connector_type ('self_hosted_search' — migration
 * 738_add_self_hosted_search_connector_type.sql), NOT folded into
 * 'licensed_api': SearXNG is a self-hosted, free, no-paid-API-key metasearch
 * engine the operator controls, not a paid/licensed third-party API the
 * other licensed_api providers (Apollo/Google/Tavily/Exa/SerpApi/Serper)
 * are — shoehorning it into 'licensed_api' would mislabel its actual
 * cost/ownership model to any operator reading the connector_type.
 *
 * Same self-contained convention as every other connector in this
 * directory (see exaSearchConnector.ts's header comment for why this does
 * NOT import searchProviderManager.ts's SearXNGSearchAdapter — wrong
 * cross-package dependency direction) — a real client built against the
 * identical documented contract that adapter already uses.
 *
 * API shape: GET {SEARXNG_BASE_URL}/search?q=<query>&format=json — requires
 * the target instance to have `search: formats: [html, json]` enabled in
 * its own settings.yml (an unset format returns HTTP 403; this connector
 * never falls back to querying a different, unconfigured instance). Result
 * field names (title/url/content) are SearXNG's well-known community
 * convention, not a formally documented schema — parsed defensively, same
 * as searchProviderManager.ts's SearXNGSearchAdapter.
 *
 * Reads SEARXNG_BASE_URL / SEARXNG_SECRET_KEY directly from process.env,
 * same self-contained convention as every other connector here. Missing
 * base URL means NotConfiguredError — never a fabricated result.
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

export interface SearxngSearchConnectorInput {
  query: string;
  limit?: number;
}

interface SearxngResultItem {
  title?: string;
  url?: string;
  content?: string;
}
interface SearxngResponseBody {
  results?: SearxngResultItem[];
}

const FETCH_TIMEOUT_MS = 15_000;

export class SearxngSearchConnector implements SourceConnector {
  readonly id = "searxng-search";
  readonly type = "self_hosted_search" as const;
  readonly termsNote =
    "Self-hosted SearXNG metasearch instance (SEARXNG_BASE_URL), not a paid/licensed third-party API — " +
    "operator-controlled infrastructure and terms. Reports rate_limited on HTTP 429 rather than " +
    "retrying blindly. Use case is the same narrow scope as TavilySearchConnector: finding a company's " +
    "official website/public presence from a name or keyword query, nothing more.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(
    private readonly baseUrl: string | null = process.env.SEARXNG_BASE_URL ?? null,
    private readonly secretKey: string | null = process.env.SEARXNG_SECRET_KEY ?? null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("searxng-search connector is disabled for this tenant");
    }
    if (!this.baseUrl) {
      throw new NotConfiguredError(
        "SearXNG is not configured (SEARXNG_BASE_URL is unset in this environment). Refusing to fabricate a search result.",
      );
    }

    const parsed = parseInput(input);
    const maxResults = Math.min(Math.max(parsed.limit ?? 5, 1), 20);

    const cacheKey = searchCacheKey(this.id, parsed.query, maxResults);
    const cached = getCachedSearchResult<ConnectorDiscoveryResult>(cacheKey);
    if (cached) return cached;

    const limiter = new SlidingWindowRateLimiter(config.rateLimitPerMinute || this.defaultRateLimitPerMinute);
    await limiter.acquire(this.clock);

    const url = new URL("/search", this.baseUrl);
    url.searchParams.set("q", parsed.query);
    url.searchParams.set("format", "json");

    const headers: Record<string, string> = {};
    if (this.secretKey) headers["x-searxng-secret"] = this.secretKey;

    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`SearXNG search request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status === 429) {
      throw new RateLimitedError("SearXNG instance rate-limited this request (HTTP 429).");
    }
    if (res.status === 403) {
      throw new Error(
        "SearXNG returned HTTP 403 — the instance at SEARXNG_BASE_URL likely does not have `json` enabled in its own search.formats setting.",
      );
    }

    let body: SearxngResponseBody;
    try {
      body = (await res.json()) as SearxngResponseBody;
    } catch (err) {
      throw new MalformedResponseError(
        `Could not parse SearXNG response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new Error(`SearXNG search request failed (HTTP ${res.status}).`);
    }

    const now = new Date().toISOString();

    const items = (body.results ?? []).filter(
      (item): item is SearxngResultItem & { url: string } => !!item && typeof item.url === "string" && item.url.length > 0,
    );
    const classifiedItems = items.map((item) => {
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : undefined;
      const classification = classifySourceUrl(item.url, title);
      return { item, title, classification };
    });

    const organizations: DiscoveredOrganization[] = [];
    for (const { item, title, classification } of classifiedItems) {
      const disposition = candidateDispositionFor(classification.classification);
      if (disposition === "reject") continue;

      const isOfficialCandidate = classification.classification === "unknown" || classification.classification === "official_website";
      let domain: string | undefined = isOfficialCandidate ? extractDomain(item.url) : undefined;
      let resolvedVia: "direct" | "independent_supporting_evidence" | "unavailable" = domain
        ? "direct"
        : "unavailable";

      if (!domain && title) {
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
          source: "searxng",
          sourceProvider: "searxng-search",
          query: parsed.query,
          snippet: typeof item.content === "string" ? item.content : undefined,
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

function parseInput(input: unknown): SearxngSearchConnectorInput {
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
  throw new Error("searxng-search connector expects { query: string, limit?: number }");
}
