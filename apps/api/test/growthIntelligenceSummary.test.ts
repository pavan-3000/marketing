import { describe, it, expect, vi, beforeEach } from "vitest";

// Same getLlmProvider mocking convention as onboarding.test.ts's own
// ai-recommendations tests: inject whichever provider behavior (not
// configured / throws / empty text / real text) each test is exercising.
const getLlmProviderMock = vi.fn();
vi.mock("../src/lib/llmProvider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/llmProvider.js")>();
  return { ...actual, getLlmProvider: getLlmProviderMock };
});

const isLlmBudgetExceededMock = vi.fn();
const recordLlmUsageMock = vi.fn();
vi.mock("../src/lib/llmBudget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/llmBudget.js")>();
  return { ...actual, isLlmBudgetExceeded: isLlmBudgetExceededMock, recordLlmUsage: recordLlmUsageMock };
});

const { generateExecutiveSummary, buildDeterministicSummary } = await import(
  "../src/lib/growthIntelligenceSummary.js"
);
import type { GrowthIntelligenceFacts } from "../src/lib/growthIntelligenceSummary.js";

const ZERO_FACTS: GrowthIntelligenceFacts = {
  domain: null,
  analysisCount: 0,
  pagesCrawled: 0,
  productsServicesCount: 0,
  valuePropositionsCount: 0,
  targetAudienceSignalsCount: 0,
  recommendedIcpIndustries: [],
  recommendedIcpSegments: [],
  pendingIcpRecommendations: 0,
  acceptedIcpProfiles: 0,
  competitorsTracked: 0,
  keywordOpportunitiesCount: 0,
  conversionOpportunitiesCount: 0,
  highSeverityConversionOpportunities: 0,
  seoHighSeverityIssues: 0,
  recommendedActionsCount: 0,
};

const REAL_FACTS: GrowthIntelligenceFacts = {
  domain: "acme.example.com",
  analysisCount: 2,
  pagesCrawled: 4,
  productsServicesCount: 5,
  valuePropositionsCount: 1,
  targetAudienceSignalsCount: 3,
  recommendedIcpIndustries: ["SaaS / Software"],
  recommendedIcpSegments: ["Startups"],
  pendingIcpRecommendations: 1,
  acceptedIcpProfiles: 1,
  competitorsTracked: 2,
  keywordOpportunitiesCount: 6,
  conversionOpportunitiesCount: 3,
  highSeverityConversionOpportunities: 1,
  seoHighSeverityIssues: 2,
  recommendedActionsCount: 4,
};

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset();
  isLlmBudgetExceededMock.mockResolvedValue(false);
  recordLlmUsageMock.mockReset();
});

describe("buildDeterministicSummary", () => {
  it("is a plain template over real counts, honestly reporting zero data", () => {
    const text = buildDeterministicSummary(ZERO_FACTS);
    expect(text).toMatch(/No website growth analysis has been run/);
    expect(text).toMatch(/No ICP has been suggested or accepted/);
    expect(text).toMatch(/No competitors are tracked yet/);
  });

  it("reflects real non-zero counts without fabricating anything beyond them", () => {
    const text = buildDeterministicSummary(REAL_FACTS);
    expect(text).toMatch(/acme\.example\.com/);
    expect(text).toMatch(/2 time\(s\)/);
    expect(text).toMatch(/SaaS \/ Software/);
    expect(text).toMatch(/2 competitor\(s\) are being tracked/);
    expect(text).toMatch(/6 keyword opportunity/);
  });
});

describe("generateExecutiveSummary", () => {
  it("returns a labeled deterministic fallback when no LLM provider is configured", async () => {
    getLlmProviderMock.mockReturnValue({ name: "not_configured", isConfigured: false, complete: vi.fn() });

    const result = await generateExecutiveSummary(ZERO_FACTS);

    expect(result.source).toBe("deterministic_fallback");
    expect(result.text).toBe(buildDeterministicSummary(ZERO_FACTS));
  });

  it("never calls the LLM provider when no analysis has ever been run — even if one is configured", async () => {
    // Growth Journey Stage 2 fix: a project with zero analyses must never get
    // an "AI-generated" paragraph narrating that it has no data. Assert the
    // provider's complete() is never invoked, not just that the end result
    // happens to look deterministic.
    const complete = vi.fn(async () => ({ text: "This project has no data yet, so I cannot analyze anything.", inputTokens: 1, outputTokens: 1 }));
    getLlmProviderMock.mockReturnValue({ name: "anthropic", isConfigured: true, complete });

    const result = await generateExecutiveSummary(ZERO_FACTS);

    expect(complete).not.toHaveBeenCalled();
    expect(result.source).toBe("deterministic_fallback");
    expect(result.text).toBe(buildDeterministicSummary(ZERO_FACTS));
  });

  it("never throws and falls back to the deterministic summary when the provider call rejects", async () => {
    getLlmProviderMock.mockReturnValue({
      name: "anthropic",
      isConfigured: true,
      complete: vi.fn(async () => {
        throw new Error("provider is down");
      }),
    });

    const result = await generateExecutiveSummary(REAL_FACTS);

    expect(result.source).toBe("deterministic_fallback");
    expect(result.text).toBe(buildDeterministicSummary(REAL_FACTS));
  });

  it("falls back to the deterministic summary when the provider returns empty/whitespace text", async () => {
    getLlmProviderMock.mockReturnValue({
      name: "anthropic",
      isConfigured: true,
      complete: vi.fn(async () => ({ text: "   ", inputTokens: 10, outputTokens: 0 })),
    });

    const result = await generateExecutiveSummary(REAL_FACTS);

    expect(result.source).toBe("deterministic_fallback");
  });

  it("returns the real provider text labeled ai_generated on success", async () => {
    getLlmProviderMock.mockReturnValue({
      name: "anthropic",
      isConfigured: true,
      complete: vi.fn(async () => ({
        text: "Acme's site has been analyzed twice with a clear SaaS ICP forming.",
        inputTokens: 120,
        outputTokens: 40,
      })),
    });

    const result = await generateExecutiveSummary(REAL_FACTS);

    expect(result).toEqual({
      text: "Acme's site has been analyzed twice with a clear SaaS ICP forming.",
      source: "ai_generated",
    });
  });

  it("falls back to the deterministic summary without calling the provider when this tenant's LLM budget is exceeded", async () => {
    const complete = vi.fn();
    getLlmProviderMock.mockReturnValue({ name: "anthropic", isConfigured: true, complete });
    isLlmBudgetExceededMock.mockResolvedValue(true);

    const tenantDb = {} as never;
    const result = await generateExecutiveSummary(REAL_FACTS, { tenantDb, tenantId: "tenant-1", projectId: "project-1" });

    expect(complete).not.toHaveBeenCalled();
    expect(result.source).toBe("deterministic_fallback");
    expect(isLlmBudgetExceededMock).toHaveBeenCalledWith(tenantDb, "tenant-1");
  });

  it("records real token usage via recordLlmUsage on a successful provider call when budget tracking is passed", async () => {
    getLlmProviderMock.mockReturnValue({
      name: "anthropic",
      isConfigured: true,
      complete: vi.fn(async () => ({ text: "A real summary.", inputTokens: 50, outputTokens: 20 })),
    });

    const tenantDb = {} as never;
    await generateExecutiveSummary(REAL_FACTS, { tenantDb, tenantId: "tenant-1", projectId: "project-1" });

    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      tenantDb,
      "tenant-1",
      "project-1",
      { text: "A real summary.", inputTokens: 50, outputTokens: 20 },
      { feature: "growth_intelligence_summary" },
    );
  });
});
