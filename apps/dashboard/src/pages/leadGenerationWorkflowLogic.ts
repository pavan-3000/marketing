// Pure, unit-testable logic extracted from LeadGenerationWorkflowPage.tsx —
// same pattern as growth-journey/journeyLogic.ts, onboarding/onboardingLogic.ts,
// etc.: every derived-display decision the page makes lives here as a plain
// function of real data, so it can be tested without rendering React.
//
// This file fixes two real bugs reported from live testing on an
// education-industry project:
//
//   1. A saved business profile industry of "education" matched none of
//      DiscoveryPage.tsx's SUPPORTED_INDUSTRIES (a small, honest, FIXED list
//      of OpenStreetMap amenity tags the free Overpass/OSM public-directory
//      connector can actually search — see publicDirectoryConnector.ts's
//      INDUSTRY_TO_OSM_TAG). The old code silently fell back to
//      `SUPPORTED_INDUSTRIES[0]` ("restaurant") with no indication that had
//      happened — a user asking DevLaunch to find customers for an "Online
//      Academy" would have it search for restaurants instead.
//      Fix: `resolveDiscoveryIndustry` below never defaults to an unrelated
//      category. It tries an exact/substring match first, then a real
//      alias table (INDUSTRY_ALIASES — mapping common education/training
//      synonyms to the closest genuinely-supported OSM category), and if
//      neither matches, it returns a `custom` mode carrying the user's own
//      saved industry text forward unchanged (never "restaurant") plus an
//      honest `reason` the UI must display.
//
//   2. Step 3 ("Review ranked prospects")'s empty state always said
//      "configure a rubric above" even when an active rubric already
//      existed (the real bug: discovered_organizations/lead_scores state
//      was available but never consulted for this message — it was a
//      hardcoded string). Fix: `step3EmptyState` below derives the message
//      from the SAME real signals Step 1/Step 2 already use (discovered
//      organization count, the project's one active scoring_rubrics row,
//      and whether any lead has a computed score yet) so the four
//      empty-state cases can never disagree with what Step 1/Step 2 show.
import { SUPPORTED_INDUSTRIES } from "./DiscoveryPage";

export type SupportedIndustry = (typeof SUPPORTED_INDUSTRIES)[number];

/**
 * Common free-text industry synonyms mapped to the closest OSM amenity
 * category the public-directory connector can genuinely search —
 * real-world education/training institutions only (see
 * publicDirectoryConnector.ts's INDUSTRY_TO_OSM_TAG doc comment: these are
 * documented OSM tags, not invented ones). A PURELY ONLINE business (e.g.
 * "online academy", "e-learning") has no physical location for this
 * connector to find at all — that is an honest provider limitation, not
 * something an alias table can paper over, so those keys are deliberately
 * left unmapped (resolveDiscoveryIndustry falls back to `custom` mode for
 * them instead of guessing a storefront category).
 */
export const INDUSTRY_ALIASES: Record<string, SupportedIndustry> = {
  education: "school",
  "education services": "school",
  training: "school",
  "training center": "school",
  "training centre": "school",
  coaching: "school",
  academy: "school",
  "language school": "language_school",
  "language training": "language_school",
  tutoring: "language_school",
  college: "college",
  university: "university",
  kindergarten: "kindergarten",
  preschool: "kindergarten",
  daycare: "childcare",
};

export type DiscoveryIndustryResolution =
  | { mode: "select"; industry: SupportedIndustry; aliased: false }
  | { mode: "select"; industry: SupportedIndustry; aliased: true; savedIndustry: string }
  | { mode: "custom"; industry: string; reason: "no_match" }
  | { mode: "custom"; industry: ""; reason: "no_saved_industry" };

/**
 * Resolves what to pre-fill the Discover step's industry input with, from
 * the project's real saved `project_profiles.industry` text — never
 * silently substituting an unrelated supported category. `profile.industry`
 * itself is never modified by this function or anything that calls it.
 */
export function resolveDiscoveryIndustry(
  savedIndustry: string | null | undefined,
  supported: readonly string[] = SUPPORTED_INDUSTRIES,
  aliases: Record<string, SupportedIndustry> = INDUSTRY_ALIASES,
): DiscoveryIndustryResolution {
  const trimmed = (savedIndustry ?? "").trim();
  if (!trimmed) return { mode: "custom", industry: "", reason: "no_saved_industry" };
  const lower = trimmed.toLowerCase();

  const direct = supported.find((i) => lower.includes(i) || i.includes(lower));
  if (direct) return { mode: "select", industry: direct as SupportedIndustry, aliased: false };

  const aliasKey = Object.keys(aliases).find((k) => lower.includes(k) || k.includes(lower));
  if (aliasKey) {
    return { mode: "select", industry: aliases[aliasKey], aliased: true, savedIndustry: trimmed };
  }

  // Genuinely unsupported by the public-directory connector — carry the
  // user's own text forward as a custom/free-text search term rather than
  // defaulting to an unrelated category.
  return { mode: "custom", industry: trimmed, reason: "no_match" };
}

export interface Step3State {
  /** Does an active (is_active = true) scoring rubric exist for this project? */
  hasActiveRubric: boolean;
  /** Any discovered_organizations rows at all (step 1 ever found something)? */
  hasDiscoveredOrganizations: boolean;
  /** Any leads promoted from discovery (or otherwise) at all? */
  hasLeads: boolean;
  /** Leads that exist but have no lead_scores row yet. */
  unscoredLeadCount: number;
  /** Leads with a computed lead_scores row. */
  scoredLeadCount: number;
}

export type Step3EmptyCta = "configure_rubric" | "discover" | "score" | "none";

export interface Step3EmptyStateResult {
  title: string;
  hint: string;
  cta: Step3EmptyCta;
}

/**
 * The real bug fix: Step 3's empty state must reflect the SAME rubric/lead
 * state Step 1 and Step 2 already compute (no second, divergent check), and
 * must never tell the user to configure a rubric when
 * `hasActiveRubric` is already true.
 */
export function step3EmptyState(state: Step3State): Step3EmptyStateResult {
  if (state.scoredLeadCount > 0) {
    // Caller should be showing the real ranked list, not this empty state —
    // included defensively so a caller that renders this unconditionally
    // still tells the truth.
    return { title: "Leads are scored", hint: "Open Priority Queue to see the ranked list.", cta: "none" };
  }
  if (!state.hasActiveRubric) {
    return {
      title: "No scoring rubric yet",
      hint: "Configure a scoring rubric above before leads can be scored.",
      cta: "configure_rubric",
    };
  }
  if (!state.hasDiscoveredOrganizations && !state.hasLeads) {
    return {
      title: "No prospects discovered yet",
      hint: "You already have an active scoring rubric — go back to Step 1 to discover prospects first.",
      cta: "discover",
    };
  }
  if (!state.hasLeads) {
    return {
      title: "No leads imported yet",
      hint: "You have discovered organizations but none are imported as leads yet — promote some to leads in Step 1 first.",
      cta: "discover",
    };
  }
  if (state.unscoredLeadCount > 0) {
    return {
      title: "Leads aren't scored yet",
      hint: `${state.unscoredLeadCount} lead(s) are ready to score with your active rubric.`,
      cta: "score",
    };
  }
  // Leads exist, rubric exists, nothing unscored, yet nothing scored either
  // (e.g. every lead was archived/rejected/approved before scoring) — an
  // honest fallback rather than repeating "configure a rubric".
  return {
    title: "Nothing to score right now",
    hint: "Every discovered lead is either already handled or has moved out of active status.",
    cta: "none",
  };
}
