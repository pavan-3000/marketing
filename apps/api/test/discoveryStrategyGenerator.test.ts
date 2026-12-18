import { describe, it, expect, vi, beforeEach } from "vitest";

const getLlmProviderMock = vi.fn();
vi.mock("../src/lib/llmProvider.js", () => ({
  getLlmProvider: () => getLlmProviderMock(),
}));

const isLlmBudgetExceededMock = vi.fn();
const recordLlmUsageMock = vi.fn();
vi.mock("../src/lib/llmBudget.js", () => ({
  isLlmBudgetExceeded: (...args: unknown[]) => isLlmBudgetExceededMock(...args),
  recordLlmUsage: (...args: unknown[]) => recordLlmUsageMock(...args),
}));

const { generateDiscoveryStrategy, buildDeterministicStrategy, gatherDiscoveryStrategyContext } = await import(
  "../src/lib/discoveryStrategyGenerator.js"
);

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";

function buildTenantDb(responses: unknown[]) {
  const query = vi.fn();
  for (const r of responses) query.mockResolvedValueOnce(r);
  return { query };
}

const PROFILE_ROW = {
  rowCount: 1,
  rows: [
    {
      company_name: "Acme Cloud",
      website_url: "https://acme.example",
      industry: "SaaS",
      value_proposition: "Automate cloud infrastructure deployments",
      target_markets: ["India"],
      metadata: { businessDescription: "We build infra automation tools.", productsServices: "CI/CD platform", customerSegments: null, marketInformation: null },
    },
  ],
};
const NO_ANALYSIS = { rowCount: 0, rows: [] };
const NO_EXISTING_ICPS = { rowCount: 0, rows: [] };
const NO_COMPETITORS = { rowCount: 0, rows: [] };

const ICP_ROW = {
  id: "33333333-3333-3333-3333-333333333333",
  name: "Engineering College Placement Officers",
  segment: "Higher education",
  description: "Engineering colleges with active placement cells seeking recruiting partners.",
  firmographics: { industries: ["college"], geographies: ["Bengaluru"] },
  decision_maker_titles: ["Training and Placement Officer", "Placement Head"],
  pain_points: ["Low recruiter turnout"],
  buying_signals: ["Hiring season approaching"],
  exclusions: ["Colleges without an engineering program"],
};

const VALID_STRATEGY = {
  targetCompanyTypes: ["Engineering colleges", "Technical institutions"],
  industry: "Higher Education",
  subIndustry: "Engineering",
  geography: "Bengaluru",
  companyCharacteristics: ["Active placement cell"],
  companySize: null,
  decisionMakerTitles: ["Training and Placement Officer", "Placement Head"],
  searchKeywords: ["engineering college placement Bengaluru"],
  recommendedSources: [{ category: "public_directory", reason: "Physical institutions are mappable via OpenStreetMap." }],
  exclusions: ["Colleges without an engineering program"],
  icpFitCriteria: "A strong fit has an active placement cell and recent recruiting activity.",
  rationale: "Grounded in the ICP's own saved name, firmographics and decision-maker titles.",
};

function mockProvider(overrides: Partial<{ isConfigured: boolean; name: string; complete: ReturnType<typeof vi.fn> }> = {}) {
  return {
    name: overrides.name ?? "anthropic",
    isConfigured: overrides.isConfigured ?? true,
    complete: overrides.complete ?? vi.fn().mockResolvedValue({ text: JSON.stringify(VALID_STRATEGY), inputTokens: 500, outputTokens: 300, model: "claude-sonnet" }),
  };
}

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset().mockResolvedValue(false);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
});

describe("gatherDiscoveryStrategyContext", () => {
  it("combines business context with the ICP's own saved fields and tracked competitors", async () => {
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, { rowCount: 1, rows: [{ name: "RivalCo" }] }]);
    const context = await gatherDiscoveryStrategyContext(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(context.business.companyName).toBe("Acme Cloud");
    expect(context.icpName).toBe("Engineering College Placement Officers");
    expect(context.icpIndustries).toEqual(["college"]);
    expect(context.icpDecisionMakerTitles).toEqual(["Training and Placement Officer", "Placement Head"]);
    expect(context.competitorNames).toEqual(["RivalCo"]);
  });
});

describe("buildDeterministicStrategy", () => {
  it("derives targeting entirely from the ICP's own real saved fields, never inventing company characteristics", async () => {
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);
    const context = await gatherDiscoveryStrategyContext(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    const strategy = buildDeterministicStrategy(context, { name: ICP_ROW.name, firmographics: ICP_ROW.firmographics });
    expect(strategy.industry).toBe("college");
    expect(strategy.geography).toBe("Bengaluru");
    expect(strategy.decisionMakerTitles).toEqual(["Training and Placement Officer", "Placement Head"]);
    expect(strategy.exclusions).toEqual(["Colleges without an engineering program"]);
    expect(strategy.companyCharacteristics).toEqual([]);
    expect(strategy.recommendedSources.some((s) => s.category === "public_directory")).toBe(true);
    expect(strategy.recommendedSources.some((s) => s.category === "apollo")).toBe(true);
    // Now that Exa/SerpApi/Serper/SearXNG are real licensed_api/self_hosted_search
    // connectors (see discoveryRun.ts's LICENSED_API_PROVIDERS), the deterministic
    // fallback also recommends Exa as a semantic-search option, never silently
    // stuck recommending only the original Tavily/Apollo pair.
    expect(strategy.recommendedSources.some((s) => s.category === "exa")).toBe(true);
    expect(strategy.recommendedSources.length).toBeLessThanOrEqual(5);
  });
});

describe("generateDiscoveryStrategy", () => {
  it("returns a deterministic fallback (never calling the provider) when no LLM is configured", async () => {
    const provider = mockProvider({ isConfigured: false });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("not_configured");
    expect(result.source).toBe("deterministic_fallback");
    expect(result.fields.geography).toBe("Bengaluru");
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("returns a deterministic fallback when the tenant's LLM budget is exceeded", async () => {
    const provider = mockProvider();
    getLlmProviderMock.mockReturnValue(provider);
    isLlmBudgetExceededMock.mockResolvedValue(true);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("budget_exceeded");
    expect(result.source).toBe("deterministic_fallback");
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("returns an AI-generated, schema-validated strategy and records real token usage", async () => {
    const provider = mockProvider();
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("ok");
    expect(result.source).toBe("ai_generated");
    expect(result.fields.targetCompanyTypes).toEqual(["Engineering colleges", "Technical institutions"]);
    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      tenantDb,
      TENANT_ID,
      PROJECT_ID,
      expect.objectContaining({ inputTokens: 500, outputTokens: 300 }),
      expect.objectContaining({ feature: "discovery_strategy_generation", icpProfileId: ICP_ROW.id }),
    );
  });

  it("retries once on invalid JSON, then succeeds", async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({ text: "not json at all", inputTokens: 100, outputTokens: 50, model: "claude-sonnet" })
      .mockResolvedValueOnce({ text: JSON.stringify(VALID_STRATEGY), inputTokens: 200, outputTokens: 150, model: "claude-sonnet" });
    const provider = mockProvider({ complete });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("ok");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("falls back to the deterministic strategy (never a fabricated one) when both attempts fail to parse", async () => {
    const complete = vi.fn().mockResolvedValue({ text: "still not json", inputTokens: 10, outputTokens: 5, model: "claude-sonnet" });
    const provider = mockProvider({ complete });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("error");
    expect(result.source).toBe("deterministic_fallback");
    expect(result.fields.geography).toBe("Bengaluru");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("falls back to the deterministic strategy when the provider call throws", async () => {
    const complete = vi.fn().mockRejectedValue(new Error("network error"));
    const provider = mockProvider({ complete });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS, NO_COMPETITORS]);

    const result = await generateDiscoveryStrategy(tenantDb as never, TENANT_ID, PROJECT_ID, ICP_ROW);
    expect(result.status).toBe("error");
    expect(result.source).toBe("deterministic_fallback");
  });
});
