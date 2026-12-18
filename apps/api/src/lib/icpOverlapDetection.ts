/**
 * ICP overlap/duplicate detection (ICP Strategy & Management redesign).
 *
 * Root problem this closes: nothing in the codebase ever compared a
 * candidate ICP (manually typed, or proposed by icpGenerator.ts's AI path)
 * against this project's OTHER existing icp_profiles rows before it got
 * persisted — a user (or the AI generator) could create "Recent Graduates",
 * "New Grads", and "Early-Career Professionals" as three unrelated rows even
 * though they describe the same segment, degrading weekly discovery
 * automation and prospect qualification (the stated problem in this sprint's
 * spec). This module is the fix: a real, deterministic, fully explainable
 * (never an opaque ML/embedding score) weighted comparison between two ICP
 * "profiles" — reusing competitorRelevanceScoring.ts's exact style
 * (term/phrase overlap arithmetic, a named weights constant, 0 means "no
 * evidence" not "fabricated absence").
 *
 * This NEVER deletes/merges/archives/approves anything itself — every
 * caller (routes/icpProfiles.ts's POST /check-overlap, and the gap-analysis
 * module) only ever returns a score + explanation for a human to act on.
 */

export interface IcpOverlapProfile {
  id: string | null;
  name: string;
  segment: string | null;
  description: string | null;
  /** Firmographic facts, already normalized to string arrays by
   * extractFirmographicProfile below — tolerant of BOTH real shapes this
   * codebase's three ICP-creation paths actually write into
   * icp_profiles.firmographics: icpGenerator.ts's singular
   * industry/geography/companySize, and growthAnalyzer.ts's accept-icp
   * plural industries/geographies/segments. */
  industries: string[];
  geographies: string[];
  companySizes: string[];
  decisionMakerTitles: string[];
  painPoints: string[];
  buyingSignals: string[];
}

export type IcpOverlapClassification = "duplicate" | "overlapping" | "distinct";

export interface IcpOverlapDimension {
  dimension: "name" | "segment_description" | "industry" | "geography" | "company_size" | "decision_maker_titles" | "pain_points" | "buying_signals";
  score: number;
  weight: number;
  matchedTerms: string[];
  /** False when NEITHER profile has any real data for this dimension — in
   * that case this dimension is excluded from the overall weighted average
   * entirely (see computeIcpOverlap) rather than scored 0, since "both
   * sides left this field blank" is an absence of information, not evidence
   * the two segments are dissimilar. Still true (applicable) when exactly
   * one side has data and the other doesn't — that asymmetry IS real
   * evidence worth a 0 on this dimension. */
  applicable: boolean;
}

export interface IcpOverlapResult {
  otherProfileId: string | null;
  otherProfileName: string;
  overlapScore: number;
  classification: IcpOverlapClassification;
  dimensions: IcpOverlapDimension[];
  reason: string;
}

/** Named, tunable weights (sum to 100) — same convention as
 * competitorRelevanceScoring.ts's RELEVANCE_WEIGHTS. Name/segment/
 * description carry the most weight since they're the most direct signal of
 * "is this describing the same customer"; decision-maker titles and pain
 * points matter because two ICPs with identical firmographics but
 * completely different buyer roles are NOT the same segment (spec: "Detect
 * duplicate customer types, buyer roles, needs and offers"). */
export const ICP_OVERLAP_WEIGHTS = {
  name: 15,
  segmentDescription: 25,
  industry: 15,
  geography: 10,
  companySize: 10,
  decisionMakerTitles: 15,
  painPoints: 5,
  buyingSignals: 5,
} as const;

/** Score thresholds (0-100). A pair scoring at/above DUPLICATE is almost
 * certainly the same segment described twice; OVERLAPPING is a real,
 * worth-reviewing overlap but not necessarily a duplicate — the UI surfaces
 * both as a warning, never a silent block. */
export const ICP_OVERLAP_DUPLICATE_THRESHOLD = 70;
export const ICP_OVERLAP_OVERLAPPING_THRESHOLD = 35;

const STOP_WORDS = new Set([
  "a", "an", "the", "of", "for", "and", "or", "in", "on", "at", "to", "with", "is", "are", "who", "that", "this",
]);

function tokenize(text: string): string[] {
  return Array.from(
    new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 1 && !STOP_WORDS.has(t)),
    ),
  );
}

/** Jaccard-style overlap over tokenized text, 0-100. Empty on BOTH sides is
 * "not applicable" (excluded from the overall average, see
 * computeIcpOverlap); empty on exactly one side is real asymmetric evidence
 * and scores 0 (never fabricated similarity). */
function textOverlapScore(a: string, b: string): { score: number; matchedTerms: string[]; applicable: boolean } {
  const tokensA = tokenize(a);
  const tokensB = new Set(tokenize(b));
  if (tokensA.length === 0 && tokensB.size === 0) return { score: 0, matchedTerms: [], applicable: false };
  if (tokensA.length === 0 || tokensB.size === 0) return { score: 0, matchedTerms: [], applicable: true };
  const matched = tokensA.filter((t) => tokensB.has(t));
  const union = new Set([...tokensA, ...tokensB]);
  const score = union.size === 0 ? 0 : Math.round((matched.length / union.size) * 100);
  return { score, matchedTerms: matched, applicable: true };
}

/** Overlap over two string LISTS (e.g. decisionMakerTitles, painPoints) —
 * each list's entries are tokenized and unioned before the same Jaccard
 * comparison, so "VP Sales" vs "Vice President of Sales" still shares real
 * tokens even though the phrases differ verbatim. */
function listOverlapScore(a: string[], b: string[]): { score: number; matchedTerms: string[]; applicable: boolean } {
  if (a.length === 0 && b.length === 0) return { score: 0, matchedTerms: [], applicable: false };
  if (a.length === 0 || b.length === 0) return { score: 0, matchedTerms: [], applicable: true };
  return textOverlapScore(a.join(" "), b.join(" "));
}

function weightedDimension(
  dimension: IcpOverlapDimension["dimension"],
  weight: number,
  result: { score: number; matchedTerms: string[]; applicable: boolean },
): IcpOverlapDimension {
  return { dimension, weight, score: result.score, matchedTerms: result.matchedTerms, applicable: result.applicable };
}

/**
 * Compares one candidate ICP against one existing ICP across every
 * dimension, returning a weighted 0-100 overlapScore plus the
 * per-dimension breakdown a UI can show as "why this was flagged" — never a
 * black-box number.
 */
export function computeIcpOverlap(candidate: IcpOverlapProfile, other: IcpOverlapProfile): IcpOverlapResult {
  const dimensions: IcpOverlapDimension[] = [
    weightedDimension("name", ICP_OVERLAP_WEIGHTS.name, textOverlapScore(candidate.name, other.name)),
    weightedDimension(
      "segment_description",
      ICP_OVERLAP_WEIGHTS.segmentDescription,
      textOverlapScore(
        [candidate.segment, candidate.description].filter(Boolean).join(" "),
        [other.segment, other.description].filter(Boolean).join(" "),
      ),
    ),
    weightedDimension("industry", ICP_OVERLAP_WEIGHTS.industry, listOverlapScore(candidate.industries, other.industries)),
    weightedDimension("geography", ICP_OVERLAP_WEIGHTS.geography, listOverlapScore(candidate.geographies, other.geographies)),
    weightedDimension("company_size", ICP_OVERLAP_WEIGHTS.companySize, listOverlapScore(candidate.companySizes, other.companySizes)),
    weightedDimension(
      "decision_maker_titles",
      ICP_OVERLAP_WEIGHTS.decisionMakerTitles,
      listOverlapScore(candidate.decisionMakerTitles, other.decisionMakerTitles),
    ),
    weightedDimension("pain_points", ICP_OVERLAP_WEIGHTS.painPoints, listOverlapScore(candidate.painPoints, other.painPoints)),
    weightedDimension("buying_signals", ICP_OVERLAP_WEIGHTS.buyingSignals, listOverlapScore(candidate.buyingSignals, other.buyingSignals)),
  ];

  // Dimensions where NEITHER profile has any real data are excluded from
  // the average entirely (renormalizing over only the dimensions that
  // actually had something to compare) — "both left this blank" must never
  // drag a score down the way real dissimilar data would.
  const applicableDimensions = dimensions.filter((d) => d.applicable);
  const totalWeight = applicableDimensions.reduce((sum, d) => sum + d.weight, 0);
  const weightedSum = applicableDimensions.reduce((sum, d) => sum + d.score * d.weight, 0);
  const overlapScore = totalWeight === 0 ? 0 : Math.round(weightedSum / totalWeight);

  const classification: IcpOverlapClassification =
    overlapScore >= ICP_OVERLAP_DUPLICATE_THRESHOLD
      ? "duplicate"
      : overlapScore >= ICP_OVERLAP_OVERLAPPING_THRESHOLD
        ? "overlapping"
        : "distinct";

  const strongestDimensions = [...dimensions]
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score * b.weight - a.score * a.weight)
    .slice(0, 3);

  const reason =
    classification === "distinct"
      ? `"${candidate.name}" looks like a distinct segment from "${other.name}" (${overlapScore}% overlap).`
      : `"${candidate.name}" overlaps ${overlapScore}% with "${other.name}", mainly on ${
          strongestDimensions.length > 0
            ? strongestDimensions.map((d) => d.dimension.replace(/_/g, " ")).join(", ")
            : "its name/description"
        }.`;

  return { otherProfileId: other.id, otherProfileName: other.name, overlapScore, classification, dimensions, reason };
}

/** Runs computeIcpOverlap against every profile in `existing`, sorted by
 * overlapScore descending — the shape routes/icpProfiles.ts's
 * POST /check-overlap and the gap-analysis module both consume. `existing`
 * should already exclude the candidate itself (by id) when comparing an
 * existing profile against its siblings. */
export function findOverlappingIcps(candidate: IcpOverlapProfile, existing: IcpOverlapProfile[]): IcpOverlapResult[] {
  return existing
    .filter((other) => other.id !== candidate.id)
    .map((other) => computeIcpOverlap(candidate, other))
    .sort((a, b) => b.overlapScore - a.overlapScore);
}

/** Raw shape of one icp_profiles DB row's fields this module needs —
 * duck-typed so callers can pass either a full pg row or a not-yet-persisted
 * candidate without a round trip to the DB. */
export interface IcpProfileRowLike {
  id?: string | null;
  name: string;
  segment?: string | null;
  description?: string | null;
  firmographics?: Record<string, unknown> | null;
  decision_maker_titles?: string[] | null;
  pain_points?: string[] | null;
  buying_signals?: string[] | null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (typeof value === "string" && value.trim().length > 0) return [value];
  return [];
}

/**
 * Normalizes any icp_profiles row (regardless of which of the three
 * existing creation paths wrote its firmographics — manual, growthAnalyzer's
 * accept-icp plural industries/geographies/segments, or icpGenerator.ts's AI
 * singular industry/geography/companySize) into the flat IcpOverlapProfile
 * shape computeIcpOverlap/findOverlappingIcps operate on. Never guesses a
 * value that isn't actually present under one of these known keys.
 */
export function extractFirmographicProfile(row: IcpProfileRowLike): IcpOverlapProfile {
  const f = row.firmographics ?? {};
  return {
    id: row.id ?? null,
    name: row.name,
    segment: row.segment ?? null,
    description: row.description ?? null,
    industries: [...asStringArray(f.industry), ...asStringArray(f.industries)],
    geographies: [...asStringArray(f.geography), ...asStringArray(f.geographies)],
    companySizes: [...asStringArray(f.companySize), ...asStringArray(f.companySizes)],
    decisionMakerTitles: row.decision_maker_titles ?? [],
    painPoints: row.pain_points ?? [],
    buyingSignals: row.buying_signals ?? [],
  };
}
