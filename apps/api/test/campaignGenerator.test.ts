import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PoolClient } from "pg";
import type { CampaignIntelligence } from "../src/lib/campaignIntelligence.js";

/**
 * Tests for apps/api/src/lib/campaignGenerator.ts — same mocking convention
 * as test/seoContentSuggestions.test.ts: ../src/lib/llmProvider.js /
 * ../src/lib/llmBudget.js are mocked directly, never global fetch, so these
 * tests exercise only this module's own orchestration (honest status
 * fallbacks, JSON parsing, the one corrective retry) rather than any real
 * provider's HTTP behavior.
 */

function fakeClient() {
  const q = vi.fn();
  return { client: { query: q } as unknown as PoolClient, q };
}

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";

function emptyIntelligence(): CampaignIntelligence {
  return {
    readiness: {
      businessProfileAvailable: false,
      websiteAnalysisAvailable: false,
      icpAvailable: false,
      competitorInfoAvailable: false,
      prospectDataAvailable: false,
      historicalCampaignDataAvailable: false,
    },
    profile: null,
    websiteAnalysis: null,
    icpProfiles: [],
    competitors: { trackedCount: 0, analyzedCount: 0, items: [] },
    keywordOpportunities: { hasOwnSiteData: false, hasCompetitorData: false, topTerms: [] },
    prospects: { totalLeads: 0, scoredLeads: 0, avgLeadScore: null, highScoringLeadCount: 0, discoveredOrganizationCount: 0 },
    historicalCampaigns: { totalCampaigns: 0, byStatus: {}, recent: [], totalRevenueWon: null, totalDealsWon: 0 },
  };
}

function validProposal() {
  return {
    campaignName: "Reach cost-conscious switchers",
    campaignType: "lead_generation",
    primaryObjective: "Generate 20 qualified demo requests this quarter",
    targetIcp: null,
    targetAudience: "Small business owners frustrated with manual bookkeeping",
    customerProblem: "Manual bookkeeping takes hours every week",
    proposedSolution: "Automated bookkeeping software",
    valueProposition: "Save 5 hours a week on bookkeeping",
    competitiveDifferentiation: null,
    competitorEvidence: [],
    recommendedChannels: ["email"],
    messagingAngle: "Time saved, not features",
    contentIdeas: ["A before/after time-saved case study"],
    cta: "Book a 15-minute demo",
    landingPageRecommendation: null,
    leadMagnetRecommendation: null,
    recommendedTimeline: "4 weeks",
    suggestedBudget: null,
    successMetrics: ["20 demo requests"],
    risksAndAssumptions: ["Assumes the audience checks email regularly"],
    whyRecommended: "Based on your business profile alone, since no other data is available yet.",
    dataSourcesUsed: ["business profile"],
    confidence: "low",
  };
}

beforeEach(() => {
  vi.resetModules();
});

describe("generateCampaignProposals", () => {
  it("returns not_configured with no proposals when no LLM key is set (real env.ts, no mocking)", async () => {
    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("not_configured");
    expect(result.proposals).toBeNull();
    expect(result.message).toBeTruthy();
  });

  it("returns budget_exceeded without ever calling the LLM when the tenant's monthly budget is used up", async () => {
    const completeMock = vi.fn(async () => {
      throw new Error("should never be called when budget is exceeded");
    });
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => true),
      recordLlmUsage: vi.fn(async () => {
        throw new Error("should never be called when budget is exceeded");
      }),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("budget_exceeded");
    expect(result.proposals).toBeNull();
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("returns real, validated proposals and records real usage when the LLM returns valid JSON on the first try", async () => {
    const proposals = [validProposal(), { ...validProposal(), campaignName: "Second campaign" }];
    const completeMock = vi.fn(async () => ({ text: JSON.stringify(proposals), inputTokens: 500, outputTokens: 300 }));
    const recordLlmUsageMock = vi.fn(async () => ({ inputTokens: 500, outputTokens: 300, estimatedCostUsd: 0.01, note: "test" }));

    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: recordLlmUsageMock,
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    // Requesting 2 here since the mock above returns 2 proposals — quantity
    // now gates the validation schema's max, so asking for fewer than the
    // mock returns would (correctly) fail validation.
    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), 2);

    expect(result.status).toBe("ok");
    expect(result.proposals).toHaveLength(2);
    expect(result.proposals?.[0].campaignName).toBe("Reach cost-conscious switchers");
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);
  });

  it("strips a markdown code fence the model added despite instructions", async () => {
    const proposals = [validProposal()];
    const completeMock = vi.fn(async () => ({ text: "```json\n" + JSON.stringify(proposals) + "\n```", inputTokens: 100, outputTokens: 50 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("ok");
    expect(result.proposals).toHaveLength(1);
  });

  it("retries once with a corrective prompt when the first response is invalid, then succeeds", async () => {
    const proposals = [validProposal()];
    const completeMock = vi
      .fn()
      .mockResolvedValueOnce({ text: "not json at all", inputTokens: 50, outputTokens: 10 })
      .mockResolvedValueOnce({ text: JSON.stringify(proposals), inputTokens: 60, outputTokens: 40 });
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 110, outputTokens: 50, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("ok");
    expect(completeMock).toHaveBeenCalledTimes(2);
    // The retry prompt must tell the model what was wrong with its own prior output.
    expect(completeMock.mock.calls[1][0]).toContain("could not be parsed");
  });

  it("resolves to status: error (never throws, never fabricates proposals) when both the original and the retry fail to parse", async () => {
    const completeMock = vi
      .fn()
      .mockResolvedValueOnce({ text: "nope", inputTokens: 10, outputTokens: 5 })
      .mockResolvedValueOnce({ text: "still nope", inputTokens: 10, outputTokens: 5 });
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 20, outputTokens: 10, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("error");
    expect(result.proposals).toBeNull();
    expect(completeMock).toHaveBeenCalledTimes(2);
  });

  it("defaults to quantity 1 when none is passed, and asks the LLM for exactly 1 in a single call", async () => {
    const completeMock = vi.fn(async () => ({ text: JSON.stringify([validProposal()]), inputTokens: 100, outputTokens: 80, model: "gpt-5.4-nano" }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "openai", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 100, outputTokens: 80, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("ok");
    expect(result.requestedQuantity).toBe(1);
    expect(result.actualQuantity).toBe(1);
    expect(result.proposals).toHaveLength(1);
    expect(completeMock).toHaveBeenCalledTimes(1);
    // The prompt must ask for exactly 1, never a fixed 3-5 range.
    expect(completeMock.mock.calls[0][0]).toContain("EXACTLY 1");
    expect(result.modelUsed).toBe("gpt-5.4-nano");
  });

  it("generates exactly the requested quantity (3) in ONE call — never 4 generated and sliced down", async () => {
    const proposals = [validProposal(), { ...validProposal(), campaignName: "Second" }, { ...validProposal(), campaignName: "Third" }];
    const completeMock = vi.fn(async () => ({ text: JSON.stringify(proposals), inputTokens: 400, outputTokens: 900 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 400, outputTokens: 900, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), 3);

    expect(result.status).toBe("ok");
    expect(result.requestedQuantity).toBe(3);
    expect(result.actualQuantity).toBe(3);
    expect(result.proposals).toHaveLength(3);
    expect(completeMock).toHaveBeenCalledTimes(1); // one call total, not one per proposal
    expect(completeMock.mock.calls[0][0]).toContain("EXACTLY 3");
  });

  it("clamps an out-of-range quantity (e.g. 4 or 0) into 1-3 rather than ever requesting more than 3", async () => {
    const completeMock = vi.fn(async () => ({ text: JSON.stringify([validProposal(), validProposal(), validProposal()]), inputTokens: 1, outputTokens: 1 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), 4);

    expect(result.requestedQuantity).toBe(3);
  });

  it("honestly reports a shortfall (never pads/fabricates) when the provider returns fewer proposals than requested", async () => {
    const completeMock = vi.fn(async () => ({ text: JSON.stringify([validProposal()]), inputTokens: 300, outputTokens: 200 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 300, outputTokens: 200, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), 3);

    expect(result.status).toBe("ok");
    expect(result.requestedQuantity).toBe(3);
    expect(result.actualQuantity).toBe(1);
    expect(result.proposals).toHaveLength(1);
    expect(result.message).toContain("only returned 1");
  });

  it("reports usage as null (never fabricated) when the LLM call itself fails before producing any tokens", async () => {
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({
        name: "anthropic",
        isConfigured: true,
        complete: vi.fn(async () => {
          throw new Error("ECONNRESET");
        }),
      }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), 2);

    expect(result.status).toBe("error");
    expect(result.usage).toBeNull();
    expect(result.modelUsed).toBeNull();
  });

  it("resolves to status: error (never throws) when the LLM call itself fails", async () => {
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({
        name: "anthropic",
        isConfigured: true,
        complete: vi.fn(async () => {
          throw new Error("ECONNRESET");
        }),
      }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(),
    }));

    const { generateCampaignProposals } = await import("../src/lib/campaignGenerator.js");
    const { client } = fakeClient();

    const result = await generateCampaignProposals(client, TENANT_ID, PROJECT_ID, emptyIntelligence());

    expect(result.status).toBe("error");
    expect(result.proposals).toBeNull();
  });
});

describe("mapToExistingChannel", () => {
  it("maps common channel names to the existing CampaignChannel enum", async () => {
    const { mapToExistingChannel } = await import("../src/lib/campaignGenerator.js");
    expect(mapToExistingChannel(["Email marketing"])).toBe("email");
    expect(mapToExistingChannel(["Social media (LinkedIn)"])).toBe("social");
    expect(mapToExistingChannel(["SEO content"])).toBe("content");
    expect(mapToExistingChannel(["In-person event"])).toBe("event");
    expect(mapToExistingChannel(["Direct mail"])).toBe("other");
    expect(mapToExistingChannel([])).toBe("other");
  });
});
