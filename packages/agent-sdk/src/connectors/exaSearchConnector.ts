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
 * SourceConnector backed by Exa's neural/semantic search API
 * (https://docs.exa.ai/reference/search), added to extend Prospect
 * Discovery's `licensed_api` provider set beyond apollo/google_search/tavily
 * (previously 3 providers in discoveryRun.ts's LICENSED_API_PROVIDERS, even
 * though a real, working Exa adapter — ExaSearchAdapter — already existed in
 * apps/api/src/lib/searchProviderManager.ts for a DIFFERENT feature
 * (Competitor Discovery / Buying-Intent Signals).
 *
 * THIS FILE DELIBERATELY DOES NOT IMPORT ExaSearchAdapter: packages/agent-sdk
 * is a dependency OF apps/api (registry.ts here is what discoveryRun.ts in
 * apps/api imports), not the other way around — an import from
 * apps/api/src/lib back into this package would be a circular/wrong-direction
 * dependency the build cannot support. This is the SAME constraint
 * TavilySearchConnector (this directory) already works under: it also does
 * not import searchProviderManager.ts's TavilySearchAdapter, despite that
 * adapter implementing the exact same Tavily contract for a different
 * feature. Consistent with that established precedent, this connector is a
 * self-contained, real client against Exa's own published API shape (same
 * request/response contract ExaSearchAdapter already proved live/working
 * against injected fake-fetch tests for competitor discovery) — not a second,
 * independently-invented implementation, and not a "thin wrapper" that would
 * require an unsupported cross-package import.
 *
 * API shape (POST https://api.exa.ai/search) — same contract
 * searchProviderManager.ts's ExaSearchAdapter already cites and uses:
 * auth via `x-api-key` header, body { query, type: "auto", numResults,
 * contents: { text: true } }, response { results: [{ title, url, text,
 * publishedDate }] }. Errors: 401 invalid key, 402 "Payment Required"
 * (credits/budget exhausted), 429 rate limit, 5xx provider-side.
 *
 * Reads EXA_API_KEY directly from process.env, same self-contained
 * convention as TavilySearchConnector/GoogleSearchConnector/ApolloConnector
 * (this package cannot import apps/api's env.ts either, same reason as
 * above). Missing key means NotConfiguredError — never a fabricated result.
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

export interface ExaSearchConnectorInput {
  query: string;
  limit?: number;
}

interface ExaResultItem {
  title?: string;
  url?: string;
  text?: string;
}
interface ExaResponseBody {
  results?: ExaResultItem[];
}

const EXA_SEARCH_ENDPOINT = "https://api.exa.ai/search";
const FETCH_TIMEOUT_MS = 15_000;

export class ExaSearchConnector implements SourceConnector {
  readonly id = "exa-search";
  readonly type = "licensed_api" as const;
  readonly termsNote =
    "Official Exa Search API (api.exa.ai/search), x-api-key authenticated. Reports rate_limited on " +
    "HTTP 402/429 rather than retrying blindly. Use case is the same narrow scope as " +
    "TavilySearchConnector: finding a company's official website/public presence from a name or " +
    "keyword query, nothing more.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(
    private readonly apiKey: string | null = process.env.EXA_API_KEY ?? null,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("exa-search connector is disabled for this tenant");
    }
    if (!this.apiKey) {
      throw new NotConfiguredError(
        "Exa is not configured (EXA_API_KEY is unset in this environment). Refusing to fabricate a search result.",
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
      res = await this.fetchImpl(EXA_SEARCH_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": this.apiKey },
        body: JSON.stringify({
          query: parsed.query,
          type: "auto",
          numResults: maxResults,
          contents: { text: true },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`Exa search request failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status === 402 || res.status === 429) {
      throw new RateLimitedError(`Exa rate/quota limit exceeded (HTTP ${res.status}).`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Exa authentication failed (HTTP ${res.status}) — the configured EXA_API_KEY is invalid.`);
    }

    let body: ExaResponseBody;
    try {
      body = (await res.json()) as ExaResponseBody;
    } catch (err) {
      throw new MalformedResponseError(
        `Could not parse Exa response as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new Error(`Exa search request failed (HTTP ${res.status}).`);
    }

    const now = new Date().toISOString();

    const items = (body.results ?? []).filter(
      (item): item is ExaResultItem & { url: string } => !!item && typeof item.url === "string" && item.url.length > 0,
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
          source: "exa",
          sourceProvider: "exa-search",
          query: parsed.query,
          snippet: typeof item.text === "string" ? item.text.slice(0, 2000) : undefined,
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

function parseInput(input: unknown): ExaSearchConnectorInput {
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
  throw new Error("exa-search connector expects { query: string, limit?: number }");
}
