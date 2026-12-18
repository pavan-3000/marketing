import type {
  ConnectorConfig,
  ConnectorDiscoveryResult,
  DiscoveredOrganization,
  SourceConnector,
} from "./types.js";
import { SlidingWindowRateLimiter } from "./rateLimiter.js";

/**
 * Connector for public business/institution directories.
 *
 * This connector is deliberately split into:
 *   1. `PublicDirectoryConnector` — the stable SourceConnector shape the
 *      rest of the platform talks to (input validation, rate limiting,
 *      mapping into ConnectorDiscoveryResult).
 *   2. `DirectoryApiClient` — a small pluggable interface for *where the
 *      listings actually come from*. A future licensed directory API (one
 *      that needs an API key we don't have in this environment) can be
 *      wired in by implementing this interface and passing it to the
 *      connector's constructor — no other code needs to change.
 *
 * WHAT'S REAL vs. WHAT NEEDS A FUTURE KEY:
 *   - `OverpassDirectoryApiClient` (the default client, used when no
 *     client is explicitly supplied) is a REAL, WORKING implementation.
 *     It queries the public, no-auth-required Overpass API
 *     (https://overpass-api.de/api/interpreter), which serves OpenStreetMap
 *     data under the Overpass API's usage policy
 *     (https://operations.osmfoundation.org/policies/overpass/ — no API
 *     key, reasonable-use rate limits, attribution required). It only
 *     supports the fixed set of business/institution categories in
 *     `INDUSTRY_TO_OSM_TAG` below (restaurants, schools, hospitals, etc.)
 *     because mapping an arbitrary free-text "industry" string to an OSM
 *     tag reliably is not something we can do honestly without a real
 *     taxonomy — for anything outside that set it throws a clear
 *     `UnsupportedIndustryError` rather than guessing or fabricating
 *     results.
 *   - A licensed, paid directory/data-provider API (e.g. a commercial
 *     firmographic/B2B directory) is NOT implemented here — we have no
 *     API key for one in this environment. `NotConfiguredDirectoryApiClient`
 *     is provided as the documented extension point: swap it in (or
 *     implement a new `DirectoryApiClient` against the real provider) once
 *     a key is available. It throws `NotConfiguredError` rather than
 *     silently returning empty or fabricated "looks real" data.
 */

export class NotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

export class UnsupportedIndustryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedIndustryError";
  }
}

/** One raw listing as returned by a directory backend, before mapping into
 * the platform's DiscoveredOrganization shape. */
export interface RawDirectoryListing {
  name: string;
  domain?: string;
  sourceUrl: string;
  rawMetadata: Record<string, unknown>;
}

export interface PublicDirectorySearchInput {
  industry: string;
  geography: string;
  /** Real, physical area name(s) to search individually instead of the
   * single `geography` string — e.g. an ICP geography of "India (Bengaluru,
   * Hyderabad, ... and nationwide remote)" expands to ["Bengaluru",
   * "Hyderabad", ...] (apps/api/src/lib/icpGeographyResolution.ts). When
   * present and non-empty, takes priority over `geography`; `geography` is
   * still required by callers/parseInput as the single-string fallback/
   * display value so existing single-location callers are unaffected. */
  geographyAreas?: string[];
  limit?: number;
}

/** Pluggable backend for `PublicDirectoryConnector`. Implement this against
 * a real directory API (free or licensed) to back the connector with that
 * source. */
export interface DirectoryApiClient {
  search(input: PublicDirectorySearchInput): Promise<RawDirectoryListing[]>;
}

/**
 * Honest stand-in for a licensed directory API we don't have credentials
 * for in this environment. Throws rather than returning fake "real-looking"
 * organizations. Wire in a real client (implementing `DirectoryApiClient`)
 * once an API key exists.
 */
export class NotConfiguredDirectoryApiClient implements DirectoryApiClient {
  constructor(private readonly providerName = "licensed directory provider") {}

  async search(): Promise<RawDirectoryListing[]> {
    throw new NotConfiguredError(
      `${this.providerName} is not configured (no API key available in this environment). ` +
        `Implement DirectoryApiClient against the real provider and pass it to ` +
        `PublicDirectoryConnector's constructor once credentials are available. ` +
        `Refusing to fabricate organizations.`,
    );
  }
}

/** Common business/institution categories mapped to their OpenStreetMap
 * `amenity`/`shop`/`office` tag. Deliberately a small, honest, fixed list —
 * NOT a general industry classifier. */
export const INDUSTRY_TO_OSM_TAG: Record<string, { key: string; value: string }> = {
  restaurant: { key: "amenity", value: "restaurant" },
  cafe: { key: "amenity", value: "cafe" },
  school: { key: "amenity", value: "school" },
  university: { key: "amenity", value: "university" },
  hospital: { key: "amenity", value: "hospital" },
  clinic: { key: "amenity", value: "clinic" },
  dentist: { key: "amenity", value: "dentist" },
  pharmacy: { key: "amenity", value: "pharmacy" },
  bank: { key: "amenity", value: "bank" },
  hotel: { key: "tourism", value: "hotel" },
  gym: { key: "leisure", value: "fitness_centre" },
  lawyer: { key: "office", value: "lawyer" },
  accountant: { key: "office", value: "accountant" },
  library: { key: "amenity", value: "library" },
  childcare: { key: "amenity", value: "childcare" },
  // Education-related categories (real, documented OSM amenity tags — see
  // https://wiki.openstreetmap.org/wiki/Key:amenity — not fabricated).
  // Added because the education/training/coaching industry had NO category
  // here at all, which silently fell through to an unrelated default
  // category ("restaurant") in the dashboard's industry picker rather than
  // genuinely searching for education businesses. These still only cover
  // PHYSICAL education institutions — a purely online academy/e-learning
  // business has no OSM presence to find, which is an honest provider
  // limitation, not something this mapping can fix (see
  // apps/dashboard/src/pages/DiscoveryPage.tsx's INDUSTRY_ALIASES comment
  // for how the dashboard handles that case instead of guessing).
  college: { key: "amenity", value: "college" },
  kindergarten: { key: "amenity", value: "kindergarten" },
  language_school: { key: "amenity", value: "language_school" },
  music_school: { key: "amenity", value: "music_school" },
  driving_school: { key: "amenity", value: "driving_school" },
};

interface OverpassElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements: OverpassElement[];
}

/**
 * Default list of public, no-auth-required Overpass API mirrors, tried in
 * order. overpass-api.de (the reference/primary instance) is well documented
 * to apply IP-level usage bans at its nginx front end that return a blanket
 * 406 Not Acceptable on EVERY subsequent request regardless of headers —
 * confirmed live (curl against overpass-api.de returns 406 with every
 * User-Agent/Accept combination tried) and confirmed by the Overpass
 * maintainers themselves (github.com/drolbr/Overpass-API/issues/791:
 * "changing the user agent to avoid the ban will not solve the root cause").
 * These bans are per-mirror and self-expire, so falling through to another
 * independently-operated mirror (both listed at
 * overpass.ch/guides/overpass-api-alternatives as real, community-run public
 * instances) is a genuine fix for that failure mode, not a workaround for a
 * bug in this code — the User-Agent header below is still correct/required
 * to avoid a *future* ban on each mirror in turn.
 */
export const DEFAULT_OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
];

const OVERPASS_USER_AGENT =
  "DevLaunchGrowthEngine-PublicDirectoryConnector/0.1 (+https://github.com/devlaunch; contact: devlaunch-dev@example.com)";

/** Tunables for endpoint retry/backoff/cooldown behavior. All optional —
 * defaults match what live testing against the real public mirrors showed
 * was needed (see docs/OVERPASS_DIAGNOSIS.md). */
export interface OverpassClientOptions {
  /** Per-request abort timeout, in ms. Default 20_000. */
  requestTimeoutMs?: number;
  /** Max attempts per endpoint for a *retryable* failure (timeout/429/5xx)
   * before giving up on that endpoint and moving to the next one. Default 3. */
  maxRetriesPerEndpoint?: number;
  /** Base delay for exponential backoff between retries on the same
   * endpoint, in ms (doubles each attempt, plus jitter). Default 500. */
  baseBackoffMs?: number;
  /** How long an endpoint that exhausted its retries is skipped for
   * subsequent calls on this client instance, in ms. Default 60_000. */
  cooldownMs?: number;
  /** Cooldown applied to an endpoint that returned 406 (observed to be a
   * standing IP-level ban on that mirror, not a transient overload — see
   * OverpassDirectoryApiClient's class doc comment). Longer than the
   * generic cooldown since retrying a ban sooner is pointless. Default
   * 900_000 (15 min). */
  banCooldownMs?: number;
  /** Overall wall-clock budget for one `search()` call, across every
   * endpoint and retry, in ms. `discover()` runs synchronously inside the
   * `POST /discovery-sources/:id/run` request (see routes/discovery.ts) —
   * there is no job queue in front of it — so unbounded retries x mirrors
   * would hang that HTTP request indefinitely. Once exceeded, no further
   * attempts are started and whatever failures were collected so far are
   * reported. Default 45_000. */
  totalBudgetMs?: number;
  /** Injectable randomness for jitter, so tests can assert exact delays. */
  random?: () => number;
  /** Injectable clock, so tests can assert budget-exceeded behavior
   * deterministically instead of racing real timers. */
  now?: () => number;
}

const DEFAULT_OPTIONS: Required<OverpassClientOptions> = {
  requestTimeoutMs: 20_000,
  maxRetriesPerEndpoint: 3,
  baseBackoffMs: 500,
  cooldownMs: 60_000,
  banCooldownMs: 900_000,
  totalBudgetMs: 45_000,
  random: Math.random,
  now: Date.now,
};

/** HTTP statuses worth retrying (same endpoint) before giving up on it:
 * 429 (rate limited) and 5xx (the public mirrors' own "at capacity, retry
 * with backoff" response is a 502 — see class doc comment) are transient.
 * 406 is a standing ban, not transient, so it is deliberately NOT retried
 * here (handled separately below). Any other 4xx (e.g. 400 — malformed
 * query) is also not retried: it will fail identically on every mirror. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

interface EndpointHealth {
  cooldownUntilMs: number;
  reason?: string;
}

/** Real, physical area names to search — `geographyAreas` (e.g. several
 * cities expanded from a composite ICP geography) takes priority when
 * present and non-empty; otherwise falls back to the single `geography`
 * string, exactly as this connector always behaved. Returns [] (never a
 * fabricated place) when neither is usable. */
function resolveSearchAreas(input: PublicDirectorySearchInput): string[] {
  const areas = (input.geographyAreas ?? []).map((a) => a.trim()).filter(Boolean);
  if (areas.length > 0) return areas;
  return input.geography && input.geography.trim() ? [input.geography.trim()] : [];
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Parses a `Retry-After` header (seconds, per RFC 9110 — the only form the
 * Overpass mirrors have been observed to send) into milliseconds. Returns
 * undefined for anything absent/unparseable so the caller falls back to its
 * own exponential backoff. */
function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds * 1000;
}

/**
 * REAL, working DirectoryApiClient backed by the public Overpass API
 * (OpenStreetMap). No API key required. `fetchFn` is injectable so tests
 * can run without a live network call. `endpoints` accepts either a single
 * URL (backward-compatible with earlier single-endpoint construction) or an
 * ordered list of mirrors to try in turn.
 *
 * Resilience strategy (added after a live P0 diagnosis found all three
 * default mirrors returning real, provider-side 502 "at capacity, retry
 * using exponential backoff" responses — not a bug in request construction,
 * DNS, TLS, or worker networking; confirmed by testing from inside the
 * worker container itself — see docs/OVERPASS_DIAGNOSIS.md):
 *   - Each endpoint gets up to `maxRetriesPerEndpoint` attempts, with
 *     exponential backoff + jitter, for retryable failures (timeout/429/5xx)
 *     — exactly what the mirrors' own error bodies ask callers to do.
 *   - An endpoint that exhausts its retries is put in a cooldown and skipped
 *     by subsequent `search()` calls on this same client instance until the
 *     cooldown expires (health-aware selection) — this client is
 *     constructed once and reused for the process lifetime via the
 *     connector registry, so cooldown state persists across discovery runs.
 *   - A 406 is treated as a standing ban (not transient — see the ban
 *     explanation below) and gets a much longer cooldown with no retries on
 *     that endpoint; the search moves on to the next mirror immediately.
 *   - Any other non-ok, non-retryable status (e.g. a 400 — malformed query)
 *     is NOT retried and is NOT treated as this-endpoint-only: it is surfaced
 *     immediately without trying the remaining mirrors, since an invalid
 *     query will fail identically everywhere.
 */
export class OverpassDirectoryApiClient implements DirectoryApiClient {
  private readonly endpoints: string[];
  private readonly options: Required<OverpassClientOptions>;
  private readonly health = new Map<string, EndpointHealth>();

  constructor(
    endpoints: string | string[] = DEFAULT_OVERPASS_ENDPOINTS,
    private readonly fetchFn: typeof fetch = fetch,
    options: OverpassClientOptions = {},
  ) {
    this.endpoints = typeof endpoints === "string" ? [endpoints] : endpoints;
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async search(input: PublicDirectorySearchInput): Promise<RawDirectoryListing[]> {
    const tag = INDUSTRY_TO_OSM_TAG[input.industry.trim().toLowerCase()];
    if (!tag) {
      throw new UnsupportedIndustryError(
        `No OSM tag mapping for industry "${input.industry}". Supported: ` +
          `${Object.keys(INDUSTRY_TO_OSM_TAG).join(", ")}.`,
      );
    }

    const areas = resolveSearchAreas(input);
    if (areas.length === 0) {
      throw new Error("geography is required for a public directory search");
    }

    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100);
    const deadline = this.options.now() + this.options.totalBudgetMs;

    if (areas.length === 1) {
      // Exact single-area behavior this connector always had — unchanged.
      return this.searchArea(areas[0], tag, limit, deadline);
    }

    // Multiple real, specific areas (e.g. several cities expanded from a
    // composite ICP geography like "India (Bengaluru, Hyderabad, ... and
    // nationwide remote)" — see apps/api/src/lib/icpGeographyResolution.ts).
    // Each area is queried independently against the SAME shared overall
    // deadline (one search() call still has one time budget, not one per
    // area), merging + deduping listings by OSM type+id. Only throws if
    // EVERY area failed outright — zero real matches across all areas is an
    // honest "no results", never a failure.
    const merged: RawDirectoryListing[] = [];
    const seenKeys = new Set<string>();
    const failures: string[] = [];
    let anySucceeded = false;

    for (const area of areas) {
      if (merged.length >= limit) break;
      try {
        const listings = await this.searchArea(area, tag, limit - merged.length, deadline);
        anySucceeded = true;
        for (const listing of listings) {
          const key = `${listing.rawMetadata.osmType ?? ""}/${listing.rawMetadata.osmId ?? listing.sourceUrl}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            merged.push(listing);
          }
        }
      } catch (err) {
        failures.push(`${area}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (!anySucceeded) {
      throw new Error(
        `Overpass API request failed for every targeted area (${areas.join(", ")}): ${failures.join("; ")}`,
      );
    }
    return merged;
  }

  /** Searches exactly ONE real named OSM area — the same endpoint-retry/
   * health/cooldown logic `search()` always used, extracted so it can be
   * reused once per area when multiple are targeted. Throws (never returns
   * partial/fabricated data) when every configured endpoint fails for this
   * one area. */
  private async searchArea(
    areaName: string,
    tag: { key: string; value: string },
    limit: number,
    deadline: number,
  ): Promise<RawDirectoryListing[]> {
    const safeAreaName = areaName.trim().replace(/"/g, '\\"');
    const query = `
      [out:json][timeout:25];
      area["name"="${safeAreaName}"]->.searchArea;
      (
        nwr["${tag.key}"="${tag.value}"](area.searchArea);
      );
      out center ${limit};
    `.trim();

    const nowCheck = this.options.now();
    const availableEndpoints = this.endpoints.filter((e) => nowCheck >= (this.health.get(e)?.cooldownUntilMs ?? 0));
    // If every endpoint is in cooldown, try them all anyway rather than
    // failing fast with a stale cache — a cooldown is a heuristic, not a
    // certainty, and a caller-visible attempt is more honest than silently
    // refusing to try.
    const endpointsToTry = availableEndpoints.length > 0 ? availableEndpoints : this.endpoints;

    const failures: string[] = [];
    for (const endpoint of endpointsToTry) {
      // Leave room for one full request-timeout window, not just "the
      // deadline hasn't technically passed yet" — otherwise a check that
      // passes by a few ms can still kick off one more ~20s attempt and
      // blow well past the intended budget (observed live: a single
      // "budget-exhausted" check before each attempt let one endpoint's
      // retries run to ~60s against a 45s budget).
      if (this.options.now() + this.options.requestTimeoutMs > deadline) {
        failures.push(`${endpoint} (skipped — overall ${this.options.totalBudgetMs}ms search budget exhausted)`);
        break;
      }
      const outcome = await this.tryEndpointWithRetries(endpoint, query, deadline);
      if (outcome.ok) {
        this.health.delete(endpoint);
        return this.mapResponse(outcome.body);
      }
      if (outcome.fatal) {
        // Not transient, not endpoint-specific — every mirror would reject
        // the same malformed query identically. Surface immediately.
        throw new Error(`Overpass API rejected the request: ${outcome.failure}`);
      }
      failures.push(outcome.failure);
    }

    throw new Error(
      `Overpass API request failed on all ${endpointsToTry.length} configured endpoint(s): ${failures.join("; ")}`,
    );
  }

  /** Attempts one endpoint, retrying transient (timeout/429/5xx) failures
   * with exponential backoff + jitter up to `maxRetriesPerEndpoint` times.
   * Updates `this.health` on give-up. Never throws — failures are reported
   * through the return shape so `search()` can decide fall-through vs.
   * fail-fast. */
  private async tryEndpointWithRetries(
    endpoint: string,
    query: string,
    deadline: number,
  ): Promise<{ ok: true; body: OverpassResponse } | { ok: false; fatal: boolean; failure: string }> {
    const { maxRetriesPerEndpoint, baseBackoffMs, cooldownMs, banCooldownMs, requestTimeoutMs, random, now } =
      this.options;

    let lastFailure = "";
    for (let attempt = 1; attempt <= maxRetriesPerEndpoint; attempt++) {
      // Same reasoning as the per-endpoint check in search(): only start an
      // attempt if there's room for its full timeout window, not merely
      // "the deadline hasn't passed yet".
      if (now() + requestTimeoutMs > deadline) {
        const reason = lastFailure
          ? `${lastFailure}, then gave up retrying — overall search budget exhausted`
          : `${endpoint} (overall search budget exhausted before this endpoint could be tried)`;
        return { ok: false, fatal: false, failure: reason };
      }
      let res: Response;
      try {
        res = await this.fetchFn(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            // Overpass's public instances return 406 Not Acceptable for
            // requests with no/default User-Agent (confirmed live) —
            // required for identification per the Overpass usage policy
            // this module's header comment already references.
            "User-Agent": OVERPASS_USER_AGENT,
          },
          body: `data=${encodeURIComponent(query)}`,
          // A network that silently drops (rather than rejects) packets to
          // one mirror would otherwise hang this call for the platform TCP
          // timeout per mirror, multiplied by every configured mirror. Capped
          // well under the query's own [timeout:25] so a slow-but-reachable
          // mirror still gets a fair chance to answer.
          signal: AbortSignal.timeout(requestTimeoutMs),
        });
      } catch (err) {
        // Network error / abort — always treated as retryable/transient.
        lastFailure = `${endpoint} (${err instanceof Error ? err.message : String(err)})`;
        if (attempt < maxRetriesPerEndpoint) {
          await sleep(this.backoffDelay(attempt, baseBackoffMs, random));
          continue;
        }
        this.health.set(endpoint, { cooldownUntilMs: now() + cooldownMs, reason: lastFailure });
        return { ok: false, fatal: false, failure: lastFailure };
      }

      if (res.ok) {
        // Read as text first, not res.json() directly: Overpass has been
        // observed to answer with HTTP 200 but a non-JSON (XML) body during
        // internal overload/rate-limiting -- a distinct failure mode from
        // the 502/504/406 cases docs/OVERPASS_DIAGNOSIS.md already covers,
        // since the HTTP status here is 200, so isRetryableStatus()/406
        // handling below never sees it. res.json() throwing on that body
        // would otherwise crash this attempt with a raw "Unexpected token
        // '<'" parse error instead of being retried like any other
        // transient failure.
        const rawBody = await res.text();
        try {
          const body = JSON.parse(rawBody) as OverpassResponse;
          return { ok: true, body };
        } catch {
          lastFailure = `${endpoint} (200 OK but non-JSON body: ${rawBody.slice(0, 300)})`;
          if (attempt < maxRetriesPerEndpoint) {
            await sleep(this.backoffDelay(attempt, baseBackoffMs, random));
            continue;
          }
          this.health.set(endpoint, { cooldownUntilMs: now() + cooldownMs, reason: lastFailure });
          return { ok: false, fatal: false, failure: lastFailure };
        }
      }

      if (res.status === 406) {
        // Standing IP-level ban at this mirror's edge, not a transient
        // overload (see class doc comment) — retrying the same mirror won't
        // help, so don't burn attempts on it; move on with a long cooldown.
        lastFailure = `${endpoint} (406 Not Acceptable — mirror is rejecting this client, treating as a standing ban)`;
        this.health.set(endpoint, { cooldownUntilMs: now() + banCooldownMs, reason: lastFailure });
        return { ok: false, fatal: false, failure: lastFailure };
      }

      if (!isRetryableStatus(res.status)) {
        // e.g. 400 — the query itself is invalid. Every mirror would reject
        // it the same way; don't retry, don't fall through to other mirrors.
        const bodyText = await res.text().catch(() => "");
        return {
          ok: false,
          fatal: true,
          failure: `${endpoint} (${res.status} ${res.statusText}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""})`,
        };
      }

      // 429 or 5xx — the mirror itself (overpass-api.de's own 502 body, live
      // confirmed) asks callers to retry with exponential backoff.
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after"));
      lastFailure = `${endpoint} (${res.status} ${res.statusText})`;
      if (attempt < maxRetriesPerEndpoint) {
        await sleep(retryAfterMs ?? this.backoffDelay(attempt, baseBackoffMs, random));
        continue;
      }
      this.health.set(endpoint, { cooldownUntilMs: Date.now() + cooldownMs, reason: lastFailure });
      return { ok: false, fatal: false, failure: lastFailure };
    }

    // Unreachable in practice (loop always returns), but keeps TS happy.
    return { ok: false, fatal: false, failure: lastFailure || `${endpoint} (unknown failure)` };
  }

  private backoffDelay(attempt: number, baseMs: number, random: () => number): number {
    const exp = baseMs * 2 ** (attempt - 1);
    const jitter = exp * 0.3 * random();
    return Math.round(exp + jitter);
  }

  private mapResponse(body: OverpassResponse): RawDirectoryListing[] {
    const listings: RawDirectoryListing[] = [];

    for (const el of body.elements ?? []) {
      const tags = el.tags ?? {};
      const name = tags.name;
      if (!name) continue; // Skip unnamed OSM elements — not a usable lead.

      const domain = extractDomain(tags.website ?? tags["contact:website"]);
      const lat = el.lat ?? el.center?.lat;
      const lon = el.lon ?? el.center?.lon;
      const sourceUrl =
        tags.website ?? tags["contact:website"] ?? `https://www.openstreetmap.org/${el.type}/${el.id}`;

      listings.push({
        name,
        domain,
        sourceUrl,
        rawMetadata: {
          source: "openstreetmap-overpass",
          osmType: el.type,
          osmId: el.id,
          lat,
          lon,
          tags,
        },
      });
    }

    return listings;
  }
}

function extractDomain(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url.startsWith("http") ? url : `https://${url}`);
    return u.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

export class PublicDirectoryConnector implements SourceConnector {
  readonly id = "public-directory";
  readonly type = "public_directory" as const;
  readonly termsNote =
    "Default backend is OpenStreetMap via the Overpass API: free, no API key, data under the " +
    "Open Database License (attribution required if republished), subject to the Overpass API " +
    "fair-use policy (https://operations.osmfoundation.org/policies/overpass/) — no bulk scraping, " +
    "respect rate limits. A licensed commercial directory backend (not configured in this " +
    "environment) would carry its own, separate terms — see that provider's agreement before " +
    "enabling it for a tenant.";
  readonly defaultRateLimitPerMinute = 10;

  constructor(private readonly client: DirectoryApiClient = new OverpassDirectoryApiClient()) {}

  async discover(input: unknown, config: ConnectorConfig): Promise<ConnectorDiscoveryResult> {
    if (!config.enabled) {
      throw new Error("public-directory connector is disabled for this tenant");
    }
    const parsed = parseInput(input);

    const limiter = new SlidingWindowRateLimiter(
      config.rateLimitPerMinute || this.defaultRateLimitPerMinute,
    );
    await limiter.acquire();

    const listings = await this.client.search(parsed);

    const now = new Date().toISOString();
    const organizations: DiscoveredOrganization[] = listings.map((l) => ({
      name: l.name,
      domain: l.domain,
      sourceUrl: l.sourceUrl,
      discoveredAt: now,
      rawMetadata: l.rawMetadata,
    }));

    // Directory search results are organization-level only; contact
    // discovery for these orgs is out of scope for this connector (a
    // website-crawl connector or licensed API may enrich contacts later).
    return { organizations, contacts: {} };
  }
}

function parseInput(input: unknown): PublicDirectorySearchInput {
  if (
    input &&
    typeof input === "object" &&
    typeof (input as Record<string, unknown>).industry === "string" &&
    typeof (input as Record<string, unknown>).geography === "string"
  ) {
    const obj = input as Record<string, unknown>;
    const geographyAreas = Array.isArray(obj.geographyAreas)
      ? (obj.geographyAreas as unknown[]).filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      : undefined;
    return {
      industry: obj.industry as string,
      geography: obj.geography as string,
      geographyAreas: geographyAreas && geographyAreas.length > 0 ? geographyAreas : undefined,
      limit: typeof obj.limit === "number" ? obj.limit : undefined,
    };
  }
  throw new Error(
    "public-directory connector expects { industry: string, geography: string, limit?: number }",
  );
}
