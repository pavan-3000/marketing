import { describe, it, expect } from "vitest";
import {
  computeIcpOverlap,
  findOverlappingIcps,
  extractFirmographicProfile,
  type IcpOverlapProfile,
} from "../src/lib/icpOverlapDetection.js";

function profile(overrides: Partial<IcpOverlapProfile>): IcpOverlapProfile {
  return {
    id: null,
    name: "Untitled",
    segment: null,
    description: null,
    industries: [],
    geographies: [],
    companySizes: [],
    decisionMakerTitles: [],
    painPoints: [],
    buyingSignals: [],
    ...overrides,
  };
}

describe("computeIcpOverlap", () => {
  it("classifies two near-identical segments described differently as 'duplicate'", () => {
    const a = profile({
      name: "Recent Graduates",
      segment: "Recent graduates seeking first full-time job",
      description: "Recent graduates who are looking for their first full-time job after finishing college.",
      industries: ["Education"],
      geographies: ["United States"],
      decisionMakerTitles: ["Self (individual consumer)"],
      painPoints: ["No work experience", "Does not know how to write a resume"],
    });
    const b = profile({
      name: "New Graduates",
      segment: "New graduates seeking first full-time job",
      description: "New graduates who are looking for a first full-time job after finishing college.",
      industries: ["Education"],
      geographies: ["United States"],
      decisionMakerTitles: ["Self (individual consumer)"],
      painPoints: ["No work experience", "Does not know how to write a resume"],
    });

    const result = computeIcpOverlap(a, b);
    expect(result.classification).toBe("duplicate");
    expect(result.overlapScore).toBeGreaterThanOrEqual(70);
    expect(result.reason).toContain("Recent Graduates");
  });

  it("classifies two genuinely different segments as 'distinct'", () => {
    const a = profile({
      name: "Engineering College Placement Officers",
      segment: "B2B institutional buyer",
      description: "Placement cell staff at engineering colleges sourcing bulk hiring partnerships.",
      industries: ["Higher education"],
      geographies: ["India"],
      decisionMakerTitles: ["Training and Placement Officer", "Placement Head"],
      painPoints: ["Low placement rate", "Limited recruiter relationships"],
    });
    const b = profile({
      name: "Upskilling Professionals",
      segment: "B2C individual learner",
      description: "Working professionals looking to learn a new technical skill to advance their career.",
      industries: ["Technology"],
      geographies: ["Global"],
      decisionMakerTitles: ["Self (individual consumer)"],
      painPoints: ["Skills gap", "Career stagnation"],
    });

    const result = computeIcpOverlap(a, b);
    expect(result.classification).toBe("distinct");
    expect(result.overlapScore).toBeLessThan(35);
  });

  it("never fabricates similarity when one side has no real data for a dimension (reports 0, not a guess)", () => {
    const a = profile({ name: "Segment A", industries: ["Retail"] });
    const b = profile({ name: "Segment B" }); // no industries at all
    const result = computeIcpOverlap(a, b);
    const industryDim = result.dimensions.find((d) => d.dimension === "industry");
    expect(industryDim?.score).toBe(0);
    expect(industryDim?.matchedTerms).toEqual([]);
    expect(industryDim?.applicable).toBe(true); // one side DID have data — real asymmetric evidence

    // Neither profile set buying signals at all — this must be excluded
    // from the weighted average (not scored 0 against them) since "both
    // left it blank" is an absence of information, not dissimilarity.
    const buyingSignalsDim = result.dimensions.find((d) => d.dimension === "buying_signals");
    expect(buyingSignalsDim?.applicable).toBe(false);
  });

  it("every dimension carries its own weight and matched terms for an explainable breakdown", () => {
    const a = profile({ name: "Mid-Market SaaS", decisionMakerTitles: ["VP Sales", "Head of Growth"] });
    const b = profile({ name: "Mid-Market SaaS Teams", decisionMakerTitles: ["VP of Sales"] });
    const result = computeIcpOverlap(a, b);
    const titlesDim = result.dimensions.find((d) => d.dimension === "decision_maker_titles");
    expect(titlesDim).toBeDefined();
    expect(titlesDim!.score).toBeGreaterThan(0);
    expect(titlesDim!.matchedTerms).toContain("sales");
  });
});

describe("findOverlappingIcps", () => {
  it("ranks existing profiles by overlap score descending and excludes the candidate's own id", () => {
    const candidate = profile({ id: "c1", name: "Career Switchers", description: "People changing careers into tech." });
    const existing = [
      profile({ id: "c1", name: "Career Switchers", description: "People changing careers into tech." }), // itself — excluded
      profile({ id: "e1", name: "Career Changers", description: "People switching careers to work in technology." }),
      profile({ id: "e2", name: "Engineering College Placement Officers", description: "Placement cell staff at colleges." }),
    ];

    const results = findOverlappingIcps(candidate, existing);
    expect(results).toHaveLength(2);
    expect(results[0].otherProfileId).toBe("e1");
    expect(results[0].overlapScore).toBeGreaterThan(results[1].overlapScore);
  });
});

describe("extractFirmographicProfile", () => {
  it("reads icpGenerator.ts's AI-generated singular firmographics shape (industry/geography/companySize)", () => {
    const row = {
      id: "p1",
      name: "Mid-Market SaaS Engineering Teams",
      segment: "Mid-market",
      description: "...",
      firmographics: { industry: "SaaS", geography: "North America", companySize: "50-500 employees" },
      decision_maker_titles: ["CTO"],
      pain_points: [],
      buying_signals: [],
    };
    const profile = extractFirmographicProfile(row);
    expect(profile.industries).toEqual(["SaaS"]);
    expect(profile.geographies).toEqual(["North America"]);
    expect(profile.companySizes).toEqual(["50-500 employees"]);
  });

  it("reads growthAnalyzer.ts's accept-icp plural firmographics shape (industries/geographies)", () => {
    const row = {
      id: "p2",
      name: "From Website Analysis",
      firmographics: { industries: ["Healthcare", "Education"], geographies: ["EU"] },
    };
    const profile = extractFirmographicProfile(row);
    expect(profile.industries).toEqual(["Healthcare", "Education"]);
    expect(profile.geographies).toEqual(["EU"]);
  });

  it("returns empty arrays (never guesses) when firmographics has neither known shape", () => {
    const row = { id: "p3", name: "Manually typed, no firmographics filled in" };
    const profile = extractFirmographicProfile(row);
    expect(profile.industries).toEqual([]);
    expect(profile.geographies).toEqual([]);
    expect(profile.companySizes).toEqual([]);
  });
});
