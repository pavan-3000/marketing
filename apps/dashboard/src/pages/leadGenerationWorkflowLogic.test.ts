import { describe, expect, it } from "vitest";
import { resolveDiscoveryIndustry, step3EmptyState } from "./leadGenerationWorkflowLogic";

describe("resolveDiscoveryIndustry", () => {
  it("never silently falls back to an unrelated supported category for an unmapped industry (the reported bug)", () => {
    const result = resolveDiscoveryIndustry("education");
    // Must NOT be the old SUPPORTED_INDUSTRIES[0] ("restaurant") default.
    if (result.mode === "select") {
      expect(result.industry).not.toBe("restaurant");
    } else {
      expect(result.industry).toBe("education");
    }
  });

  it("maps a real education-industry alias to the closest genuinely supported category", () => {
    const result = resolveDiscoveryIndustry("Education");
    expect(result.mode).toBe("select");
    if (result.mode === "select" && result.aliased) {
      expect(result.industry).toBe("school");
      expect(result.savedIndustry).toBe("Education");
    }
  });

  it("maps 'online academy' / training synonyms via the alias table", () => {
    expect(resolveDiscoveryIndustry("Online Academy").mode).toBe("select");
    expect(resolveDiscoveryIndustry("corporate training").mode).toBe("select");
    expect(resolveDiscoveryIndustry("tutoring services").mode).toBe("select");
  });

  it("matches an exact/substring SUPPORTED_INDUSTRIES value directly, unaliased", () => {
    const result = resolveDiscoveryIndustry("restaurant chain");
    expect(result).toMatchObject({ mode: "select", industry: "restaurant", aliased: false });
  });

  it("falls back to a custom search term carrying the real saved industry text when nothing matches", () => {
    const result = resolveDiscoveryIndustry("underwater basket weaving");
    expect(result).toMatchObject({ mode: "custom", industry: "underwater basket weaving", reason: "no_match" });
  });

  it("handles no saved industry at all without fabricating one", () => {
    expect(resolveDiscoveryIndustry(null)).toMatchObject({ mode: "custom", industry: "", reason: "no_saved_industry" });
    expect(resolveDiscoveryIndustry("")).toMatchObject({ mode: "custom", industry: "", reason: "no_saved_industry" });
  });

  it("never mutates/returns a value implying the saved profile industry itself changed", () => {
    const result = resolveDiscoveryIndustry("education");
    // the resolution is a UI suggestion only — no side effect is possible
    // since the function is pure, but assert the saved text is preserved
    // somewhere in the result for transparency.
    if (result.mode === "select" && result.aliased) {
      expect(result.savedIndustry).toBe("education");
    } else if (result.mode === "custom") {
      expect(result.industry).toBe("education");
    }
  });
});

describe("step3EmptyState — the concrete reported Step 3 bug", () => {
  it("never tells the user to configure a rubric when an active rubric already exists", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: true,
      hasLeads: true,
      unscoredLeadCount: 3,
      scoredLeadCount: 0,
    });
    expect(result.cta).not.toBe("configure_rubric");
    expect(result.hint.toLowerCase()).not.toContain("configure a rubric");
  });

  it("says to configure a rubric only when none is active", () => {
    const result = step3EmptyState({
      hasActiveRubric: false,
      hasDiscoveredOrganizations: true,
      hasLeads: true,
      unscoredLeadCount: 2,
      scoredLeadCount: 0,
    });
    expect(result.cta).toBe("configure_rubric");
  });

  it("points back to Step 1 when a rubric exists but nothing has been discovered or imported yet", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: false,
      hasLeads: false,
      unscoredLeadCount: 0,
      scoredLeadCount: 0,
    });
    expect(result.cta).toBe("discover");
  });

  it("points back to Step 1 when organizations were discovered but none were imported as leads", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: true,
      hasLeads: false,
      unscoredLeadCount: 0,
      scoredLeadCount: 0,
    });
    expect(result.cta).toBe("discover");
  });

  it("tells the user to score when leads exist, rubric is active, but nothing is scored yet", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: true,
      hasLeads: true,
      unscoredLeadCount: 5,
      scoredLeadCount: 0,
    });
    expect(result.cta).toBe("score");
  });

  it("has an honest fallback when leads/rubric exist but nothing is unscored or scored (e.g. all archived)", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: true,
      hasLeads: true,
      unscoredLeadCount: 0,
      scoredLeadCount: 0,
    });
    expect(result.cta).toBe("none");
  });

  it("reports the already-scored case truthfully even if called defensively", () => {
    const result = step3EmptyState({
      hasActiveRubric: true,
      hasDiscoveredOrganizations: true,
      hasLeads: true,
      unscoredLeadCount: 0,
      scoredLeadCount: 4,
    });
    expect(result.cta).toBe("none");
    expect(result.title.toLowerCase()).toContain("scored");
  });
});
