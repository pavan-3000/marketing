/**
 * Shared ICP geography resolution — fixes the live Stage 5 (Prospect
 * Discovery) failure "geography is required for a public directory search"
 * thrown by packages/agent-sdk/src/connectors/publicDirectoryConnector.ts's
 * OverpassDirectoryApiClient.
 *
 * Root cause: an ICP's saved geography lives under ONE of two incompatible
 * `firmographics` shapes, with no shared reader tolerating both:
 *   - singular free-text string `firmographics.geography` — written by the
 *     dashboard editor (apps/dashboard/src/pages/IcpWorkspacePage.tsx) and
 *     icpGenerator.ts's AI ICP generator.
 *   - plural array `firmographics.geographies` — written only by
 *     growthAnalyzer.ts's accept-ICP flow.
 * discoverySourceRecommendations.ts's `resolveIcpGeography`,
 * prospectingCampaigns.ts's `startCampaignRun`, and routes/discovery.ts's
 * `/run-waterfall` icpProfileId-targeting block each only ever read the
 * plural shape — for a singular-shape ICP (the common case for an
 * AI-generated ICP) this silently resolves to nothing, which upstream code
 * persisted/passed through as an empty string rather than treating it as
 * genuinely absent, hitting the connector's own blank-string check.
 * icpOverlapDetection.ts's `extractFirmographicProfile` already merges both
 * shapes (`asStringArray(f.geography)` concatenated with
 * `asStringArray(f.geographies)`) for its own overlap-scoring purpose — this
 * module mirrors that exact merge convention (duplicated, not imported,
 * same reasoning discoverySourceRecommendations.ts's own header comment
 * already gives for why these small resolvers live separately per call
 * site rather than as one cross-cutting import).
 *
 * SECOND, DEEPER ISSUE this module fixes: even once correctly read, an
 * AI-generated ICP's geography can be a single composite descriptive string
 * — e.g. "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and
 * nationwide remote)" — not an exact OpenStreetMap area name. Overpass can
 * only match ONE real named `area` per query
 * (`area["name"="..."]->.searchArea`), so passing that whole string through
 * verbatim would never match any real OSM area even once "geography is
 * required" stops being the error. `parseGeographyAreas` splits this into
 * the real, physical places actually named (the cities), explicitly
 * dropping "nationwide remote"/"remote" fragments — never a physical
 * location a map-based directory search can match — and falls back to the
 * bare country name only when no real city survives that filter.
 */

const GLOBAL_PLACEHOLDER_PREFIX = "Global (";
const REMOTE_RE = /\bremote\b/i;
const NATIONWIDE_RE = /\bnationwide\b/i;

function isRealGeographyValue(candidate: string): boolean {
  return candidate.length > 0 && !candidate.startsWith(GLOBAL_PLACEHOLDER_PREFIX);
}

function isRemotePlaceholder(candidate: string): boolean {
  return REMOTE_RE.test(candidate) || NATIONWIDE_RE.test(candidate);
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value];
  return [];
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const key = v.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  }
  return out;
}

/** Tolerates both `firmographics.geography` (a plain unknown so callers can
 * pass a raw DB jsonb value without a cast) and `firmographics.geographies`. */
export interface IcpFirmographicsGeographyShape {
  geography?: unknown;
  geographies?: unknown;
}

/**
 * Every real (non-placeholder) saved geography text entry, tolerating both
 * the singular string shape and the plural array shape — merged but kept as
 * distinct entries (not joined into one string) so a plural-shape ICP with
 * genuinely multiple independent target geographies is treated the same way
 * a composite single-entry string is: each entry is later expanded into its
 * own real area name(s) by `parseGeographyAreas`.
 */
export function extractIcpGeographyTexts(
  firmographics: IcpFirmographicsGeographyShape | null | undefined,
): string[] {
  const merged = [...asStringList(firmographics?.geography), ...asStringList(firmographics?.geographies)];
  return merged.map((g) => g.trim()).filter(isRealGeographyValue);
}

/**
 * The ICP's own saved geography as ONE display/fallback string — the first
 * real entry found, or null when none was saved. Same contract as the
 * pre-existing `resolveIcpGeography` in discoverySourceRecommendations.ts
 * (same return shape, same callers: buildIcpSearchQuery,
 * discoveryStrategyGenerator.ts's buildDeterministicStrategy) — this is the
 * corrected implementation, reading both firmographics shapes instead of
 * only the plural one.
 */
export function resolveIcpGeographyText(
  firmographics: IcpFirmographicsGeographyShape | null | undefined,
): string | null {
  return extractIcpGeographyTexts(firmographics)[0] ?? null;
}

/**
 * Splits ONE free-text geography entry into the real, physical area name(s)
 * a directory/mapping search (Overpass) can target:
 *   - "Country (City1, City2, ... and nationwide remote)" -> the listed
 *     cities, with any "remote"/"nationwide remote" fragment dropped.
 *   - "Country (nationwide remote)" (no real city survives the filter) ->
 *     falls back to the country alone — a real, searchable place.
 *   - A bare string with no parenthetical ("Chennai", "India") -> itself,
 *     unchanged (country or city — Overpass matches a named OSM area
 *     regardless of its admin level, so there is no need to classify which
 *     one this is). This is the exact single-area behavior the connector
 *     already had and must keep working unchanged for a simple ICP.
 *   - "remote" / "nationwide remote" alone -> [] — never a physical
 *     location; the caller must treat this as unresolved, never guess one.
 */
export function parseGeographyAreas(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const parenMatch = trimmed.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  if (parenMatch) {
    const country = parenMatch[1].trim();
    const cities = parenMatch[2]
      .split(/\s*,\s*|\s+and\s+/i)
      .map((c) => c.trim())
      .filter(Boolean)
      .filter((c) => !isRemotePlaceholder(c));
    if (cities.length > 0) return dedupe(cities);
    return country && !isRemotePlaceholder(country) ? [country] : [];
  }

  if (isRemotePlaceholder(trimmed)) return [];
  return [trimmed];
}

/**
 * Full resolution: every real saved geography entry (singular or plural
 * firmographics shape), each expanded into its real physical area name(s),
 * deduped (case-insensitive). This is what a public_directory (Overpass)
 * search should actually try — one query per returned area, in order —
 * instead of a single composite/descriptive string Overpass could never
 * match. Returns [] (never fabricates a place) when nothing physical can be
 * resolved, e.g. no saved geography at all, or it only ever said
 * "nationwide remote".
 */
export function resolveIcpGeographyAreas(
  firmographics: IcpFirmographicsGeographyShape | null | undefined,
): string[] {
  const texts = extractIcpGeographyTexts(firmographics);
  return dedupe(texts.flatMap((t) => parseGeographyAreas(t)));
}
