import { env } from "../config/env.js";
import { searchCacheKey, getCachedSearchResult, setCachedSearchResult } from "@devlaunch/agent-sdk";

/**
 * searchProviderManager.ts: a pluggable Search Provider Manager for
 * competitor auto-discovery (apps/api/src/lib/competitorDiscoveryProvider.ts),
 * removing that feature's previous hard dependency on SerpAPI alone.
 *
 * Same "interface + real per-provider classes + NotConfigured fallback"
 * shape this codebase already uses for llmProvider.ts / webSearchProvider.ts
 * / hunterProvider.ts — deliberately mirrored for consistency. This is a
 * SEPARATE module from webSearchProvider.ts (which serves the agent
 * platform's generic web-search tool, Tavily/Serper only) even though
 * Tavily is shared between the two feature's provider lists: competitor
 * discovery has its own provider set (Tavily, SearXNG, Exa, SerpAPI) and its
 * own fallback/status semantics (point 6 of this feature's spec: try a
 * configured primary, fall back to a configured fallback, record which
 * provider actually returned each result, bounded retries/timeouts) that
 * webSearchProvider.ts's simpler single-provider resolver does not need.
 *
 * CRITICAL HONESTY STATEMENT (same convention as every other optional
 * external provider in this codebase): no real TAVILY_API_KEY / EXA_API_KEY
 * / SEARXNG_BASE_URL is configured in this environment. Every adapter below
 * is real, working client code written against each provider's own
 * currently-published API documentation (cited per-adapter), but has only
 * ever been exercised against injected fake `fetch` responses in
 * test/searchProviderManager.test.ts — never against a real
 * api.tavily.com / api.exa.ai / self-hosted SearXNG instance. That gap is
 * reported as BLOCKED, not hidden, same as SerpApi's own pre-existing
 * honesty statement in serpProvider.ts / competitorDiscoveryProvider.ts.
 *
 * SearXNG caveat: its JSON response's exact result-object field names are
 * NOT documented on docs.searxng.org/dev/search_api.html (confirmed by
 * direct inspection of that page during this work) — the field names used
 * below (title/url/content/engine) are SearXNG's well-known, widely-observed
 * community convention, not a cited official spec. Parsing is therefore
 * defensive (every field optional, missing ones become empty strings/null)
 * rather than asserting a schema the docs don't actually commit to.
 */

// ---------------------------------------------------------------------------
// Shared interface
// ---------------------------------------------------------------------------

export interface NormalizedSearchResult {
  title: string;
  url: string;
  snippet: string;
  /** Which provider actually returned this specific result (spec point 9: "source provider"). */
  provider: string;
  /** The exact query string that produced this result. */
  query: string;
  /** ISO-8601 timestamp of when this result was fetched (spec point 9: "discovered timestamp"). */
  discoveredAt: string;
}

export type SearchProviderStatus =
  | "configured" // a real credential/base-URL is set, not yet known to be healthy or unhealthy
  | "available" // configured AND the most recent real call succeeded
  | "temporarily_unavailable" // configured, but the most recent real call failed (timeout/network/5xx)
  | "quota_exhausted" // configured, but the most recent real call was rejected for quota/credits/rate-limit
  | "not_configured"; // no credential/base-URL set at all

export interface SearchProviderOptions {
  maxResults?: number;
  timeoutMs?: number;
}

export interface SearchProvider {
  readonly name: string;
  /** Best-known current status, honestly derived from configuration + the outcome of the most recent real call (never guessed). */
  status(): SearchProviderStatus;
  search(query: string, options?: SearchProviderOptions): Promise<NormalizedSearchResult[]>;
}

export class SearchProviderNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SearchProviderNotConfiguredError";
  }
}

/** A real, classified failure from a search provider API — never thrown for a merely-empty result set. */
export class SearchProviderApiError extends Error {
  readonly status: number | null;
  readonly kind: "quota_exhausted" | "temporarily_unavailable" | "invalid_response";

  constructor(message: string, status: number | null, kind: SearchProviderApiError["kind"]) {
    super(message);
    this.name = "SearchProviderApiError";
    this.status = status;
    this.kind = kind;
  }
}

export class SearchProviderTimeoutError extends Error {
  constructor(provider: string, timeoutMs: number) {
    super(`${provider} search request timed out after ${timeoutMs}ms`);
    this.name = "SearchProviderTimeoutError";
  }
}

export class SearchProviderNetworkError extends Error {
  constructor(provider: string, cause: unknown) {
    super(`${provider} search request failed before a response was received: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "SearchProviderNetworkError";
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESULTS = 10;

export interface SearchFetcher {
  (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }): Promise<Response>;
}

function defaultFetcher(): SearchFetcher {
  return (url, init) => fetch(url, init);
}

function nowIso(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// NotConfigured fallback (never returned by the resolver's provider list —
// exported for direct use/tests only, same pattern as llmProvider.ts's
// NotConfiguredLlmProvider).
// ---------------------------------------------------------------------------

export class NotConfiguredSearchProvider implements SearchProvider {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  status(): SearchProviderStatus {
    return "not_configured";
  }
  async search(): Promise<NormalizedSearchResult[]> {
    throw new SearchProviderNotConfiguredError(`${this.name} is not configured.`);
  }
}

// ---------------------------------------------------------------------------
// Tavily adapter
//
// API shape CONFIRMED live against Tavily's own published docs
// (docs.tavily.com/documentation/api-reference/endpoint/search, fetched
// 2026-11-23 — same citation already used in webSearchProvider.ts, reused
// here since it's the same provider/endpoint):
//   - Auth: `Authorization: Bearer <api_key>` header.
//   - Request: POST https://api.tavily.com/search, body { query,
//     max_results?, search_depth? }.
//   - Response: { results: [{ title, url, content, score, published_date? }] }.
//   - Errors: no documented error-body shape beyond HTTP status — 401
//     invalid key, 429 rate limit, 434 best-effort-tier overload, 5xx
//     provider-side.
// ---------------------------------------------------------------------------

const TAVILY_BASE_URL = "https://api.tavily.com/search";

interface TavilyResponseBody {
  results?: { title?: string; url?: string; content?: string; published_date?: string | null }[];
}

export class TavilySearchAdapter implements SearchProvider {
  readonly name = "tavily";
  private lastOutcome: "ok" | "quota_exhausted" | "unavailable" | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly options: { fetcher?: SearchFetcher } = {},
  ) {}

  status(): SearchProviderStatus {
    if (this.lastOutcome === "quota_exhausted") return "quota_exhausted";
    if (this.lastOutcome === "unavailable") return "temporarily_unavailable";
    if (this.lastOutcome === "ok") return "available";
    return "configured";
  }

  async search(query: string, opts: SearchProviderOptions = {}): Promise<NormalizedSearchResult[]> {
    const maxResults = opts.maxResults ?? DEFAULT_MAX_RESULTS;
    // Credit-saving cache (searchResultCache.ts, shared with
    // tavilySearchConnector.ts/webSearchProvider.ts): an identical query run
    // again within the TTL window reuses the prior real result instead of
    // spending another Tavily credit — common in a demo/test environment
    // that re-runs "Discover competitors" for the same project repeatedly.
    const cacheKey = searchCacheKey(this.name, query, maxResults);
    const cached = getCachedSearchResult<NormalizedSearchResult[]>(cacheKey);
    if (cached) {
      this.lastOutcome = "ok";
      return cached;
    }

    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetcher = this.options.fetcher ?? defaultFetcher();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetcher(TAVILY_BASE_URL, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          search_depth: "basic",
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.lastOutcome = "unavailable";
      if (err instanceof Error && err.name === "AbortError") throw new SearchProviderTimeoutError(this.name, timeoutMs);
      throw new SearchProviderNetworkError(this.name, err);
    }
    clearTimeout(timer);

    if (response.status === 429 || response.status === 434) {
      this.lastOutcome = "quota_exhausted";
      throw new SearchProviderApiError(`Tavily rate/quota limit (HTTP ${response.status})`, response.status, "quota_exhausted");
    }
    if (!response.ok) {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError(`Tavily API returned HTTP ${response.status}`, response.status, "temporarily_unavailable");
    }

    let parsed: TavilyResponseBody | null;
    try {
      parsed = (await response.json()) as TavilyResponseBody;
    } catch {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError("Tavily API returned an unparseable response body", response.status, "invalid_response");
    }

    this.lastOutcome = "ok";
    const discoveredAt = nowIso();
    const results = (parsed.results ?? []).map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      snippet: r.content ?? "",
      provider: this.name,
      query,
      discoveredAt,
    }));
    setCachedSearchResult(cacheKey, results);
    return results;
  }
}

// ---------------------------------------------------------------------------
// SearXNG adapter
//
// API shape CONFIRMED live against docs.searxng.org/dev/search_api.html
// (fetched 2026-11-24): GET/POST {SEARXNG_BASE_URL}/search?q=<query>&format=json
// requires `search: formats: [html, json]` enabled in that instance's own
// settings.yml — an unset format returns HTTP 403, and this adapter never
// falls back to querying a different, unconfigured instance (spec point 5).
// Response result-object field names are NOT documented on that page (see
// this file's header comment) — parsed defensively below.
// ---------------------------------------------------------------------------

interface SearxngResultItem {
  title?: string;
  url?: string;
  content?: string;
  publishedDate?: string | null;
}
interface SearxngResponseBody {
  results?: SearxngResultItem[];
}

export class SearXNGSearchAdapter implements SearchProvider {
  readonly name = "searxng";
  private lastOutcome: "ok" | "quota_exhausted" | "unavailable" | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly options: { secretKey?: string | null; fetcher?: SearchFetcher } = {},
  ) {}

  status(): SearchProviderStatus {
    if (this.lastOutcome === "quota_exhausted") return "quota_exhausted";
    if (this.lastOutcome === "unavailable") return "temporarily_unavailable";
    if (this.lastOutcome === "ok") return "available";
    return "configured";
  }

  async search(query: string, opts: SearchProviderOptions = {}): Promise<NormalizedSearchResult[]> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetcher = this.options.fetcher ?? defaultFetcher();
    const url = new URL("/search", this.baseUrl);
    url.searchParams.set("q", query);
    url.searchParams.set("format", "json");

    const headers: Record<string, string> = {};
    // Not a SearXNG feature — see env.ts's searxngSecretKey doc comment for
    // why this is a DevLaunch convention, not an upstream auth mechanism.
    if (this.options.secretKey) headers["x-searxng-secret"] = this.options.secretKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetcher(url.toString(), { method: "GET", headers, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      this.lastOutcome = "unavailable";
      if (err instanceof Error && err.name === "AbortError") throw new SearchProviderTimeoutError(this.name, timeoutMs);
      throw new SearchProviderNetworkError(this.name, err);
    }
    clearTimeout(timer);

    if (response.status === 429) {
      this.lastOutcome = "quota_exhausted";
      throw new SearchProviderApiError("SearXNG instance rate-limited this request (HTTP 429)", 429, "quota_exhausted");
    }
    if (response.status === 403) {
      // Per the docs: "Requesting an unset format will return a 403
      // Forbidden error." — a real, documented, non-retryable
      // misconfiguration (json format not enabled), not a transient outage.
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError(
        "SearXNG returned HTTP 403 — the instance at SEARXNG_BASE_URL likely does not have `json` enabled in its " +
          "own search.formats setting (docs.searxng.org/admin/settings/settings_search.html).",
        403,
        "temporarily_unavailable",
      );
    }
    if (!response.ok) {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError(`SearXNG returned HTTP ${response.status}`, response.status, "temporarily_unavailable");
    }

    let parsed: SearxngResponseBody | null;
    try {
      parsed = (await response.json()) as SearxngResponseBody;
    } catch {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError("SearXNG returned an unparseable response body", response.status, "invalid_response");
    }

    this.lastOutcome = "ok";
    const discoveredAt = nowIso();
    return (parsed.results ?? []).map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      snippet: r.content ?? "",
      provider: this.name,
      query,
      discoveredAt,
    }));
  }
}

// ---------------------------------------------------------------------------
// Exa adapter
//
// API shape CONFIRMED live against docs.exa.ai/reference/search's embedded
// OpenAPI spec (fetched 2026-11-24): POST https://api.exa.ai/search, auth via
// `x-api-key` header, body { query, type: "auto", numResults, contents:
// { text: true } }. Response { results: [{ title, url, text,
// publishedDate }] } — `title`/`url` are confirmed-required fields in the
// spec; `text`/`publishedDate` were read from a summarized (not verbatim)
// tail of the spec, so this adapter also tolerates their absence rather than
// asserting they're always present. Errors: 401 invalid key, 402 "Payment
// Required" (team credits/budget exhausted — this platform's
// "quota_exhausted"), 429 rate limit, 500/503 provider-side.
// ---------------------------------------------------------------------------

const EXA_BASE_URL = "https://api.exa.ai/search";

interface ExaResultItem {
  title?: string;
  url?: string;
  text?: string;
  publishedDate?: string | null;
}
interface ExaResponseBody {
  results?: ExaResultItem[];
}

export class ExaSearchAdapter implements SearchProvider {
  readonly name = "exa";
  private lastOutcome: "ok" | "quota_exhausted" | "unavailable" | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly options: { fetcher?: SearchFetcher } = {},
  ) {}

  status(): SearchProviderStatus {
    if (this.lastOutcome === "quota_exhausted") return "quota_exhausted";
    if (this.lastOutcome === "unavailable") return "temporarily_unavailable";
    if (this.lastOutcome === "ok") return "available";
    return "configured";
  }

  async search(query: string, opts: SearchProviderOptions = {}): Promise<NormalizedSearchResult[]> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetcher = this.options.fetcher ?? defaultFetcher();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetcher(EXA_BASE_URL, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": this.apiKey },
        body: JSON.stringify({
          query,
          type: "auto",
          numResults: opts.maxResults ?? DEFAULT_MAX_RESULTS,
          contents: { text: true },
        }),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      this.lastOutcome = "unavailable";
      if (err instanceof Error && err.name === "AbortError") throw new SearchProviderTimeoutError(this.name, timeoutMs);
      throw new SearchProviderNetworkError(this.name, err);
    }
    clearTimeout(timer);

    if (response.status === 402 || response.status === 429) {
      this.lastOutcome = "quota_exhausted";
      throw new SearchProviderApiError(
        `Exa reported ${response.status === 402 ? "credits/budget exhausted" : "rate limit exceeded"} (HTTP ${response.status})`,
        response.status,
        "quota_exhausted",
      );
    }
    if (!response.ok) {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError(`Exa API returned HTTP ${response.status}`, response.status, "temporarily_unavailable");
    }

    let parsed: ExaResponseBody | null;
    try {
      parsed = (await response.json()) as ExaResponseBody;
    } catch {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError("Exa API returned an unparseable response body", response.status, "invalid_response");
    }

    this.lastOutcome = "ok";
    const discoveredAt = nowIso();
    return (parsed.results ?? []).map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      snippet: r.text ?? "",
      provider: this.name,
      query,
      discoveredAt,
    }));
  }
}

// ---------------------------------------------------------------------------
// SerpAPI adapter — RETAINED legacy provider (spec: "retain as a legacy
// optional provider", "Do not remove SerpAPI until the new providers have
// passed the tests"). Same real request/response shape already verified in
// serpProvider.ts / competitorDiscoveryProvider.ts's own pre-existing doc
// comments — reused here unchanged, just adapted to the new shared
// interface/normalized-result shape.
// ---------------------------------------------------------------------------

const SERPAPI_BASE_URL = "https://serpapi.com/search.json";

interface SerpApiRawResult {
  title?: string;
  link?: string;
  displayed_link?: string;
  snippet?: string;
}
interface SerpApiRawResponse {
  error?: string;
  search_metadata?: { status?: string };
  organic_results?: SerpApiRawResult[];
}

export class SerpApiSearchAdapter implements SearchProvider {
  readonly name = "serpapi";
  private lastOutcome: "ok" | "quota_exhausted" | "unavailable" | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly options: { fetcher?: SearchFetcher } = {},
  ) {}

  status(): SearchProviderStatus {
    if (this.lastOutcome === "quota_exhausted") return "quota_exhausted";
    if (this.lastOutcome === "unavailable") return "temporarily_unavailable";
    if (this.lastOutcome === "ok") return "available";
    return "configured";
  }

  async search(query: string, opts: SearchProviderOptions = {}): Promise<NormalizedSearchResult[]> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const fetcher = this.options.fetcher ?? defaultFetcher();

    const url = new URL(SERPAPI_BASE_URL);
    url.searchParams.set("engine", "google");
    url.searchParams.set("q", query);
    url.searchParams.set("num", String(opts.maxResults ?? DEFAULT_MAX_RESULTS));
    url.searchParams.set("api_key", this.apiKey);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let response: Response;
    try {
      response = await fetcher(url.toString(), { method: "GET", headers: {}, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      this.lastOutcome = "unavailable";
      if (err instanceof Error && err.name === "AbortError") throw new SearchProviderTimeoutError(this.name, timeoutMs);
      throw new SearchProviderNetworkError(this.name, err);
    }
    clearTimeout(timer);

    if (response.status === 429) {
      this.lastOutcome = "quota_exhausted";
      throw new SearchProviderApiError("SerpApi rate limit exceeded (HTTP 429)", 429, "quota_exhausted");
    }

    let body: SerpApiRawResponse | null;
    try {
      body = (await response.json()) as SerpApiRawResponse;
    } catch {
      body = null;
    }

    if (!response.ok || body?.error || body?.search_metadata?.status === "Error") {
      this.lastOutcome = "unavailable";
      throw new SearchProviderApiError(
        body?.error ?? `SerpApi returned HTTP ${response.status}`,
        response.status,
        "temporarily_unavailable",
      );
    }

    this.lastOutcome = "ok";
    const discoveredAt = nowIso();
    return (body?.organic_results ?? []).map((r) => ({
      title: r.title ?? "",
      url: r.link ?? "",
      snippet: r.snippet ?? "",
      provider: this.name,
      query,
      discoveredAt,
    }));
  }
}

// ---------------------------------------------------------------------------
// Manager: tries providers in order, records which provider answered,
// bounded (walks the ordered list exactly once — no unbounded retry loop).
// ---------------------------------------------------------------------------

export interface SearchAttempt {
  provider: string;
  outcome: "success" | "not_configured" | "quota_exhausted" | "temporarily_unavailable" | "error";
  message?: string;
}

export interface SearchManagerResult {
  results: NormalizedSearchResult[];
  /** The provider whose results are returned, or null if every provider failed/was unconfigured. */
  providerUsed: string | null;
  /** One entry per provider actually tried, in order, for diagnostics/audit. */
  attempts: SearchAttempt[];
}

export class SearchProviderManager {
  constructor(private readonly providers: SearchProvider[]) {}

  /** Real-time status of every provider this manager was built with, for the UI (spec point 12). */
  statuses(): { provider: string; status: SearchProviderStatus }[] {
    return this.providers.map((p) => ({ provider: p.name, status: p.status() }));
  }

  async search(query: string, options: SearchProviderOptions = {}): Promise<SearchManagerResult> {
    const attempts: SearchAttempt[] = [];

    for (const provider of this.providers) {
      if (provider.status() === "not_configured") {
        attempts.push({ provider: provider.name, outcome: "not_configured" });
        continue;
      }
      try {
        const results = await provider.search(query, options);
        attempts.push({ provider: provider.name, outcome: "success" });
        return { results, providerUsed: provider.name, attempts };
      } catch (err) {
        if (err instanceof SearchProviderApiError && err.kind === "quota_exhausted") {
          attempts.push({ provider: provider.name, outcome: "quota_exhausted", message: err.message });
        } else {
          const message = err instanceof Error ? err.message : String(err);
          attempts.push({ provider: provider.name, outcome: "temporarily_unavailable", message });
        }
        // Fall through to the next configured provider — bounded by the
        // fixed-length `providers` array, never an unbounded retry.
      }
    }

    return { results: [], providerUsed: null, attempts };
  }
}

// ---------------------------------------------------------------------------
// Resolver — the one place competitor-discovery call sites should use.
// ---------------------------------------------------------------------------

const PROVIDER_FACTORIES: Record<"tavily" | "searxng" | "exa" | "serpapi", () => SearchProvider | null> = {
  tavily: () => (env.tavilyApiKey ? new TavilySearchAdapter(env.tavilyApiKey) : null),
  searxng: () =>
    env.searxngBaseUrl
      ? new SearXNGSearchAdapter(env.searxngBaseUrl, { secretKey: env.searxngSecretKey })
      : null,
  exa: () => (env.exaApiKey ? new ExaSearchAdapter(env.exaApiKey) : null),
  serpapi: () => (env.serpApiKey ? new SerpApiSearchAdapter(env.serpApiKey) : null),
};

const DEFAULT_PRIORITY: Array<"tavily" | "searxng" | "exa" | "serpapi"> = ["tavily", "searxng", "exa", "serpapi"];

/**
 * Builds the ordered provider chain for competitor auto-discovery. With no
 * explicit SEARCH_PROVIDER_PRIMARY/_FALLBACK override, every configured
 * provider is included, in the fixed preference order documented on
 * env.ts's searchProviderPrimary field (tavily, searxng, exa, serpapi last).
 * An explicit override naming an unconfigured provider is a fail-loud
 * startup error (same convention as webSearchProviderOverride).
 */
export function getCompetitorSearchProviders(): SearchProviderManager {
  if (env.searchProviderPrimary) {
    const ordered: Array<"tavily" | "searxng" | "exa" | "serpapi"> = [env.searchProviderPrimary];
    if (env.searchProviderFallback && env.searchProviderFallback !== env.searchProviderPrimary) {
      ordered.push(env.searchProviderFallback);
    }
    const providers: SearchProvider[] = [];
    for (const name of ordered) {
      const provider = PROVIDER_FACTORIES[name]();
      if (!provider) {
        throw new SearchProviderNotConfiguredError(
          `SEARCH_PROVIDER_${name === env.searchProviderPrimary ? "PRIMARY" : "FALLBACK"}=${name} but its credential/base-URL is not set.`,
        );
      }
      providers.push(provider);
    }
    return new SearchProviderManager(providers);
  }

  const providers = DEFAULT_PRIORITY.map((name) => PROVIDER_FACTORIES[name]()).filter(
    (p): p is SearchProvider => p !== null,
  );
  return new SearchProviderManager(providers);
}

/** For the UI's provider-status panel — includes every POSSIBLE provider, configured or not (spec point 12's full status list). */
export function getAllCompetitorSearchProviderStatuses(): { provider: string; status: SearchProviderStatus }[] {
  return (Object.keys(PROVIDER_FACTORIES) as Array<keyof typeof PROVIDER_FACTORIES>).map((name) => {
    const provider = PROVIDER_FACTORIES[name]();
    return { provider: name, status: provider ? provider.status() : "not_configured" };
  });
}
