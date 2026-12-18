/**
 * Shared types + pure helpers for rendering a lead's rubric-based fit score
 * wherever it shows up (Prospect Discovery cards, Priority Queue rows, Lead
 * Detail) — one place for "what a score/fit/explanation looks like" instead
 * of three copy-pasted renderings.
 *
 * Every field here mirrors a real column already produced by the scoring
 * engine (apps/api/src/lib/scoreLead.ts / apps/api/src/routes/scoring.ts,
 * backed by the lead_scores table — packages/db/migrations/032). Nothing in
 * this file invents a signal the engine doesn't actually compute.
 */

export interface CriterionScore {
  score: number;
  maxScore: number;
  hasEvidence: boolean;
  evidenceSummary?: string;
  evidenceSource?: string;
}

/** The shape GET .../lead-scores/:leadId and POST .../recompute return (scoring.ts). */
export interface LeadScore {
  id: string;
  lead_id: string;
  rubric_id: string | null;
  total_score: string | number;
  criteria_evidence: Record<string, CriterionScore>;
  why_summary: string;
  next_research_note: string | null;
  computed_at: string;
}

/**
 * Fit tier (high/medium/low). IMPORTANT: no such tier/enum exists anywhere
 * in the backend today — scoring_rubrics/lead_scores only ever produce a
 * single 0-100 total_score (packages/db/migrations/031-032; confirmed by
 * reading apps/api/src/lib/scoreLead.ts and routes/scoring.ts end to end).
 * This is a new, transparent bucketing of that real score, introduced here
 * (and nowhere else) so Prospect Discovery/Priority Queue can filter and
 * badge by fit the way the task asks — it never changes or re-derives the
 * underlying score itself, which stays exactly what the engine computed.
 * Thresholds are deliberately round and documented, not tuned/hidden.
 */
export type FitTier = "high" | "medium" | "low";

export const FIT_THRESHOLDS = {
  /** total_score >= this => "high" fit. */
  HIGH: 70,
  /** total_score >= this (and < HIGH) => "medium" fit; below this => "low". */
  MEDIUM: 40,
} as const;

/** null input (no score yet) => null fit — never a fabricated default tier. */
export function classifyFit(totalScore: number | string | null | undefined): FitTier | null {
  if (totalScore === null || totalScore === undefined) return null;
  const n = Number(totalScore);
  if (!Number.isFinite(n)) return null;
  if (n >= FIT_THRESHOLDS.HIGH) return "high";
  if (n >= FIT_THRESHOLDS.MEDIUM) return "medium";
  return "low";
}

export const FIT_LABELS: Record<FitTier, string> = {
  high: "High fit",
  medium: "Medium fit",
  low: "Low fit",
};

export const FIT_TIER_OPTIONS: FitTier[] = ["high", "medium", "low"];

/** Inclusive [min, max] total_score band for a fit tier — for building a minLeadScore/maxLeadScore query. */
export function fitScoreRange(tier: FitTier): { min: number; max: number } {
  if (tier === "high") return { min: FIT_THRESHOLDS.HIGH, max: 100 };
  if (tier === "medium") return { min: FIT_THRESHOLDS.MEDIUM, max: FIT_THRESHOLDS.HIGH - 1 };
  return { min: 0, max: FIT_THRESHOLDS.MEDIUM - 1 };
}
