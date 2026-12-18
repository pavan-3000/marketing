import { describe, it, expect } from "vitest";
import {
  scoreCandidateRelevance,
  classifyScore,
  isNonCompetitorHost,
  nonBusinessContentReason,
  RELEVANCE_WEIGHTS,
  type BusinessProfile,
  type CandidateExtraction,
} from "../src/lib/competitorRelevanceScoring.js";

function extraction(overrides: Partial<CandidateExtraction> = {}): CandidateExtraction {
  return {
    combinedText: "",
    productsServices: [],
    valuePropositions: [],
    audienceSignals: [],
    industries: [],
    geographies: [],
    segments: [],
    ...overrides,
  };
}

describe("RELEVANCE_WEIGHTS", () => {
  it("sums to 1 and matches the spec's exact rubric percentages", () => {
    expect(RELEVANCE_WEIGHTS.productServiceSimilarity).toBeCloseTo(0.35);
    expect(RELEVANCE_WEIGHTS.industrySimilarity).toBeCloseTo(0.25);
    expect(RELEVANCE_WEIGHTS.targetAudienceSimilarity).toBeCloseTo(0.2);
    expect(RELEVANCE_WEIGHTS.customerProblemSimilarity).toBeCloseTo(0.1);
    expect(RELEVANCE_WEIGHTS.geographicOverlap).toBeCloseTo(0.1);
    const total = Object.values(RELEVANCE_WEIGHTS).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1);
  });
});

describe("classifyScore", () => {
  it("classifies >=80 strong, 60-79 possible, <60 rejected", () => {
    expect(classifyScore(95)).toBe("strong");
    expect(classifyScore(80)).toBe("strong");
    expect(classifyScore(79)).toBe("possible");
    expect(classifyScore(60)).toBe("possible");
    expect(classifyScore(59)).toBe("rejected");
    expect(classifyScore(0)).toBe("rejected");
  });
});

describe("isNonCompetitorHost / nonBusinessContentReason", () => {
  it("rejects a broad but documented set of non-business hosts", () => {
    for (const host of ["indeed.com", "wikipedia.org", "reddit.com", "linkedin.com", "nytimes.com", "g2.com"]) {
      expect(isNonCompetitorHost(host)).toBe(true);
    }
    expect(isNonCompetitorHost("a-real-business.example")).toBe(false);
  });

  it("flags job-posting, forum, and dictionary content patterns by title/snippet", () => {
    expect(nonBusinessContentReason("CRM Specialist - Now Hiring", "Apply now for this role.")).toMatch(/job/);
    expect(nonBusinessContentReason("r/sales CRM thread", "posted by u/salesguy, 12 comments (12)")).toMatch(/forum/);
    expect(nonBusinessContentReason("CRM", "Definition of CRM: customer relationship management.")).toMatch(/dictionary/);
    expect(nonBusinessContentReason("BrightDesk CRM", "CRM software for small sales teams.")).toBeNull();
  });

  it("distinguishes generic 'top N' advice content (still rejected) from a real 'top N alternatives/competitors' roundup (not rejected) — query types 3/6 are designed to surface competitor roundups, and a real competitor's own self-published comparison page must still reach the crawl/score step", () => {
    expect(nonBusinessContentReason("10 Best CRM Tools", "Top 10 ways to pick a CRM.")).toMatch(/listicle/);
    expect(nonBusinessContentReason("Top 10 CRM Alternatives to Creatio", "Creatio is a leading CRM alternative...")).toBeNull();
    expect(nonBusinessContentReason("Best Zendesk Competitors", "Compare Zendesk vs top support software.")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Five business-category fixtures (spec section 9) — synthetic data only.
// ---------------------------------------------------------------------------

const PROFILES: Record<string, BusinessProfile> = {
  crmSoftware: {
    domain: "synthetic-crm.example",
    companyName: "Synthetic CRM Co",
    industry: "SaaS / Software",
    productsServices: ["CRM software", "sales pipeline tracking"],
    valuePropositions: ["we help small sales teams close more deals"],
    targetAudienceSignals: ["small sales teams"],
    geographies: ["United States"],
    segments: ["Small & Medium Business"],
  },
  digitalMarketingAgency: {
    domain: "synthetic-agency.example",
    companyName: "Synthetic Growth Agency",
    industry: "Marketing / Agency",
    productsServices: ["digital marketing campaigns", "paid advertising management"],
    valuePropositions: ["we help brands grow through paid advertising campaigns"],
    targetAudienceSignals: ["agency", "founders"],
    geographies: ["United Kingdom"],
    segments: ["Agencies"],
  },
  ecommerceBusiness: {
    domain: "synthetic-shop.example",
    companyName: "Synthetic Shop Co",
    industry: "E-commerce / Retail",
    productsServices: ["online store checkout", "retail inventory management"],
    valuePropositions: ["we help retailers sell online with an easy checkout"],
    targetAudienceSignals: ["retailers"],
    geographies: ["Canada"],
    segments: [],
  },
  devopsConsulting: {
    domain: "synthetic-devops.example",
    companyName: "Synthetic DevOps Partners",
    industry: "Professional Services",
    productsServices: ["devops consulting", "cloud infrastructure migration"],
    valuePropositions: ["we help engineering teams migrate to the cloud"],
    targetAudienceSignals: ["developers"],
    geographies: ["Germany"],
    segments: ["Developers"],
  },
  onlineEducationPlatform: {
    domain: "synthetic-academy.example",
    companyName: "Synthetic Online Academy",
    industry: "Education",
    productsServices: ["online courses", "student learning platform"],
    valuePropositions: ["we help students learn new skills through online courses"],
    targetAudienceSignals: ["students"],
    geographies: ["India"],
    segments: [],
  },
};

// Fixtures of obviously-irrelevant crawled candidate content, reused across
// every business category — these must score low/rejected regardless of
// the project's own business profile.
const IRRELEVANT_FIXTURES: Record<string, CandidateExtraction> = {
  jobListing: extraction({
    combinedText: "We are hiring a Senior Accountant. Apply now. Salary range $60k-$80k. Job description: manage ledgers.",
  }),
  blogPost: extraction({
    combinedText: "10 tips for staying productive while working from home. Here are our top tips for remote workers.",
  }),
  wikipediaPage: extraction({
    combinedText: "This is an encyclopedia article about the history of commerce, with citations and references.",
  }),
  forumThread: extraction({
    combinedText: "Posted by u/randomuser: does anyone have recommendations? Reply from another user below.",
  }),
};

describe.each(Object.entries(PROFILES))("business category: %s", (_name, profile) => {
  it("scores each irrelevant fixture low (rejected) regardless of the project's real business profile", () => {
    for (const [fixtureName, candidate] of Object.entries(IRRELEVANT_FIXTURES)) {
      const result = scoreCandidateRelevance(profile, candidate);
      expect(classifyScore(result.score), `${fixtureName} unexpectedly scored high`).toBe("rejected");
    }
  });

  it("scores a plausible same-category business fixture as strong or possible", () => {
    const plausible = extraction({
      combinedText: `${profile.valuePropositions[0]}. We offer ${profile.productsServices.join(" and ")} for ${
        profile.targetAudienceSignals[0] ?? "our customers"
      } in ${profile.geographies[0] ?? "the market"}.`,
      productsServices: profile.productsServices,
      valuePropositions: profile.valuePropositions,
      audienceSignals: profile.targetAudienceSignals,
      industries: [profile.industry ?? ""],
      geographies: profile.geographies,
      segments: profile.segments,
    });
    const result = scoreCandidateRelevance(profile, plausible);
    expect(["strong", "possible"]).toContain(classifyScore(result.score));
    expect(result.reasons.some((r) => /matches your product|shares your target-audience|matches your industry/i.test(r))).toBe(
      true,
    );
  });
});

describe("insufficient business-profile data", () => {
  it("degrades to whatever real signals ARE available rather than crashing", () => {
    const sparseProfile: BusinessProfile = {
      domain: "sparse.example",
      companyName: null,
      industry: null,
      productsServices: ["widgets"],
      valuePropositions: [],
      targetAudienceSignals: [],
      geographies: [],
      segments: [],
    };
    const candidate = extraction({ combinedText: "We sell widgets and gadgets.", productsServices: ["widgets"] });
    const result = scoreCandidateRelevance(sparseProfile, candidate);
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.subScores.industrySimilarity.reason).toMatch(/no industry on file/i);
    expect(result.subScores.geographicOverlap.reason).toMatch(/no geography on file/i);
  });
});
