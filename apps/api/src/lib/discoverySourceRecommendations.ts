import { INDUSTRY_TO_OSM_TAG } from "@devlaunch/agent-sdk";
import { resolveIcpGeographyText, resolveIcpGeographyAreas } from "./icpGeographyResolution.js";

/**
 * "Set up recommended sources" (Prospect Discovery first-run fix) — real
 * ICP-aware config for the two discovery connector types that can actually
 * run today (SUPPORTED_CONNECTOR_TYPES in discoveryRun.ts): public_directory
 * (free, no credential, OpenStreetMap) and licensed_api (Tavily/Apollo,
 * credential-gated). Every function here is pure/DB-free so it's unit
 * testable without mocking Postgres — the route handler is the only thing
 * that reads/writes the database.
 *
 * This deliberately duplicates (not imports) two small algorithms that
 * already exist elsewhere, for the same cross-boundary reason
 * routes/discoveryAutomation.ts's currentIsoWeekStartUtc doc comment already
 * documents (apps/api has no build dependency on apps/worker, and
 * apps/dashboard is a separate app apps/api can't import from either):
 *   - the industry/alias resolution mirrors apps/dashboard/src/pages/
 *     leadGenerationWorkflowLogic.ts's resolveDiscoveryIndustry/
 *     INDUSTRY_ALIASES (same "never guess an unrelated category" rule).
 *   - the search-query shape mirrors apps/worker/src/agents/
 *     icpQueryGeneration.ts's generateIcpSearchQueries (same "ICP name +
 *     geography, split on &/and" approach), adapted to this codebase's own
 *     firmographics.geographies[] field (plural — see routes/discovery.ts's
 *     existing icpProfileId-targeting code for that same field name).
 * The one list that IS shared, never duplicated, is INDUSTRY_TO_OSM_TAG
 * itself (imported from @devlaunch/agent-sdk, which apps/api already
 * depends on) — there is exactly one real list of OSM-supported categories.
 */

export interface IcpForRecommendations {
  name: string;
  firmographics: {
    industries?: string[] | null;
    geographies?: string[] | null;
    /** Singular free-text shape (dashboard editor / AI ICP generator) — see icpGeographyResolution.ts for why both shapes must be read. */
    geography?: string | null;
  } | null;
}

// Common free-text industry/vertical words mapped to the closest genuinely-
// supported OSM category. Deliberately small and honest: anything not
// listed here, and not a direct/substring match against a real
// INDUSTRY_TO_OSM_TAG key, resolves to `category: null` rather than a
// guessed/wrong category.
const INDUSTRY_ALIASES: Record<string, string> = {
  education: "school",
  "education services": "school",
  training: "school",
  "training center": "school",
  "training centre": "school",
  coaching: "school",
  academy: "school",
  "language school": "language_school",
  "driving school": "driving_school",
  "music school": "music_school",
  childcare: "childcare",
  daycare: "childcare",
  healthcare: "clinic",
  medical: "clinic",
  legal: "lawyer",
  accounting: "accountant",
  finance: "bank",
  banking: "bank",
  hospitality: "hotel",
  fitness: "gym",
};

/** Strips a trailing parenthetical qualifier a human operator tacked onto
 * the ICP name for their own bookkeeping — describes DevLaunch's own offer,
 * not the prospect's identity, so it would only pollute a search/category
 * match. Same behavior as icpQueryGeneration.ts's stripParenthetical. */
function stripParenthetical(text: string): string {
  return text.replace(/\s*\([^)]*\)\s*$/, "").trim();
}

function splitCompoundName(text: string): string[] {
  const parts = text
    .split(/\s*(?:&|\band\b)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [text];
}

export interface DirectoryCategoryResolution {
  /** A real INDUSTRY_TO_OSM_TAG key, or null when nothing honestly matches. */
  category: string | null;
  /** Which ICP text (an industry, or the ICP name itself) produced the match — for an honest "why we recommended this" explanation. Null when category is null. */
  matchedFrom: string | null;
}

/**
 * Finds the closest real, supported OpenStreetMap category for this ICP —
 * checked against its saved firmographics.industries first, then its own
 * name (e.g. "Engineering College Placement Officers" contains "college").
 * Never returns an unrelated category: no match anywhere means
 * `category: null`, and the caller must treat public_directory as
 * unavailable for this ICP rather than silently defaulting to "restaurant"
 * or any other category.
 */
export function resolveIcpDirectoryCategory(icp: IcpForRecommendations): DirectoryCategoryResolution {
  const supported = Object.keys(INDUSTRY_TO_OSM_TAG);
  const candidates = [...(icp.firmographics?.industries ?? []), stripParenthetical(icp.name)]
    .map((c) => (c ?? "").trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const direct = supported.find((s) => lower.includes(s) || s.includes(lower));
    if (direct) return { category: direct, matchedFrom: candidate };
    const alias = INDUSTRY_ALIASES[lower];
    if (alias && supported.includes(alias)) return { category: alias, matchedFrom: candidate };
    const words = lower.split(/\s+/);
    const wordMatch = words.find((w) => supported.includes(w) || INDUSTRY_ALIASES[w]);
    if (wordMatch) {
      const resolved = supported.includes(wordMatch) ? wordMatch : INDUSTRY_ALIASES[wordMatch];
      if (resolved) return { category: resolved, matchedFrom: candidate };
    }
  }
  return { category: null, matchedFrom: null };
}

/** The ICP's own saved target geography, or null when none was saved — never
 * fabricated, and never recommendIcp's own "Global (...)" placeholder (that
 * string describes an absence of real geo targeting, not a real place a
 * connector should search). Reads BOTH the singular `firmographics.geography`
 * string shape (dashboard editor / AI ICP generator) and the plural
 * `firmographics.geographies` array shape (growthAnalyzer's accept-ICP flow)
 * — see icpGeographyResolution.ts's header comment for why a single-shape
 * reader silently dropped a singular-shape ICP's real geography. */
export function resolveIcpGeography(icp: IcpForRecommendations): string | null {
  return resolveIcpGeographyText(icp.firmographics);
}

/**
 * The ICP's saved geography expanded into the real, physical area name(s) a
 * public_directory (OpenStreetMap/Overpass) search can actually target —
 * e.g. "India (Bengaluru, Hyderabad, ... and nationwide remote)" becomes
 * ["Bengaluru", "Hyderabad", ...] (cities only; "nationwide remote" is
 * never treated as a place). Empty when nothing physical can be resolved —
 * never a fabricated location.
 */
export function resolveIcpGeographyAreasFor(icp: IcpForRecommendations): string[] {
  return resolveIcpGeographyAreas(icp.firmographics);
}

/**
 * Builds ONE real, ICP-specific search query for a licensed_api (web-search)
 * source, from the ICP's own name + geography — same shape as
 * apps/worker/src/agents/icpQueryGeneration.ts's generateIcpSearchQueries
 * (see this file's header comment for why it's duplicated, not imported).
 * Splits a compound name ("Engineering Colleges & Placement Offices") into
 * its real component so the query stays specific rather than vague.
 */
export function buildIcpSearchQuery(icp: IcpForRecommendations): string {
  const geography = resolveIcpGeography(icp);
  const baseName = stripParenthetical(icp.name);
  const parts = splitCompoundName(baseName);
  const combined = parts.join(" ");
  return geography ? `${combined} in ${geography}` : combined;
}
