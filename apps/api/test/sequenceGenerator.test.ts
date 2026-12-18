import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PoolClient } from "pg";
import type { CampaignIntelligence } from "../src/lib/campaignIntelligence.js";
import type { SequenceGenerationInput } from "../src/lib/sequenceGenerator.js";

/**
 * Tests for apps/api/src/lib/sequenceGenerator.ts — same mocking convention
 * as test/campaignGenerator.test.ts (../src/lib/llmProvider.js /
 * ../src/lib/llmBudget.js mocked directly, never global fetch).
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

function baseInput(): SequenceGenerationInput {
  return {
    objective: "Book demos with cost-conscious switchers",
    preferredChannels: ["email"],
    stepCount: 3,
    durationDays: 10,
  };
}

function validProposal() {
  return {
    name: "Switcher demo sequence",
    description: "A short, value-led sequence for leads evaluating a switch.",
    objective: "Book demos with cost-conscious switchers",
    steps: [
      { dayOffset: 0, stepType: "email", messageDraftVariantChannel: "email", purpose: "Introduction", taskInstructions: null },
      { dayOffset: 3, stepType: "call_task", messageDraftVariantChannel: null, purpose: "Follow-up call", taskInstructions: "Ask about current pain points." },
      { dayOffset: 7, stepType: "final_note", messageDraftVariantChannel: null, purpose: "Final follow-up", taskInstructions: null },
    ],
    whyRecommended: "Based on your business profile alone, since no other data is available yet.",
    confidence: "low",
  };
}

beforeEach(() => {
  vi.resetModules();
});

describe("generateSequenceProposal", () => {
  it("returns not_configured with no proposal when no LLM key is set (real env.ts, no mocking)", async () => {
    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("not_configured");
    expect(result.proposal).toBeNull();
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

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("budget_exceeded");
    expect(result.proposal).toBeNull();
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("returns a real, validated proposal and records real usage when the LLM returns valid JSON on the first try", async () => {
    const proposal = validProposal();
    const completeMock = vi.fn(async () => ({ text: JSON.stringify(proposal), inputTokens: 400, outputTokens: 250 }));
    const recordLlmUsageMock = vi.fn(async () => ({ inputTokens: 400, outputTokens: 250, estimatedCostUsd: 0.01, note: "test" }));

    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: recordLlmUsageMock,
    }));

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("ok");
    expect(result.proposal?.name).toBe("Switcher demo sequence");
    expect(result.proposal?.steps).toHaveLength(3);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);
  });

  it("strips a markdown code fence the model added despite instructions", async () => {
    const proposal = validProposal();
    const completeMock = vi.fn(async () => ({ text: "```json\n" + JSON.stringify(proposal) + "\n```", inputTokens: 100, outputTokens: 50 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 100, outputTokens: 50, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("ok");
    expect(result.proposal?.name).toBe("Switcher demo sequence");
  });

  it("retries once with a corrective prompt when the first response is invalid, then succeeds", async () => {
    const proposal = validProposal();
    const completeMock = vi
      .fn()
      .mockResolvedValueOnce({ text: "not json at all", inputTokens: 50, outputTokens: 10 })
      .mockResolvedValueOnce({ text: JSON.stringify(proposal), inputTokens: 80, outputTokens: 60 });
    const recordLlmUsageMock = vi.fn(async () => ({ inputTokens: 130, outputTokens: 70, estimatedCostUsd: 0, note: "test" }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: recordLlmUsageMock,
    }));

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("ok");
    expect(completeMock).toHaveBeenCalledTimes(2);
    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      client,
      TENANT_ID,
      PROJECT_ID,
      expect.objectContaining({ inputTokens: 130, outputTokens: 70 }),
      expect.anything(),
    );
  });

  it("resolves to status: error (never throws, never fabricates a proposal) when both the original and the retry fail to parse", async () => {
    const completeMock = vi.fn(async () => ({ text: "still not json", inputTokens: 10, outputTokens: 5 }));
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 20, outputTokens: 10, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("error");
    expect(result.proposal).toBeNull();
    expect(completeMock).toHaveBeenCalledTimes(2);
  });

  it("resolves to status: error (never throws) when the LLM call itself fails", async () => {
    const completeMock = vi.fn(async () => {
      throw new Error("network down");
    });
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateSequenceProposal } = await import("../src/lib/sequenceGenerator.js");
    const { client } = fakeClient();

    const result = await generateSequenceProposal(client, TENANT_ID, PROJECT_ID, emptyIntelligence(), baseInput(), null);

    expect(result.status).toBe("error");
    expect(result.proposal).toBeNull();
  });
});
