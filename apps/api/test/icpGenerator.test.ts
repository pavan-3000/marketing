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

const { generateIcpCandidates, gatherIcpGenerationContext, summarizeIcpGenerationContext } = await import(
  "../src/lib/icpGenerator.js"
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

const VALID_CANDIDATE = {
  name: "Mid-Market SaaS Engineering Teams",
  segment: "Mid-market SaaS",
  description: "Engineering-led SaaS companies scaling their infrastructure.",
  industry: "SaaS",
  geography: "India",
  companySize: "50-500 employees",
  businessModel: "B2B SaaS",
  productsServices: "CI/CD platform",
  painPoints: ["Slow deployments", "Manual infra scaling"],
  decisionMakerTitles: ["CTO", "VP Engineering"],
  buyingSignals: ["Hiring platform engineers"],
  exclusions: ["Pre-seed startups"],
  rationale: "This segment matches the business's own stated infra-automation focus.",
};

function mockProvider(overrides: Partial<{ isConfigured: boolean; name: string; complete: ReturnType<typeof vi.fn> }> = {}) {
  return {
    name: overrides.name ?? "anthropic",
    isConfigured: overrides.isConfigured ?? true,
    complete: overrides.complete ?? vi.fn().mockResolvedValue({ text: JSON.stringify([VALID_CANDIDATE]), inputTokens: 500, outputTokens: 300, model: "claude-sonnet" }),
  };
}

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset().mockResolvedValue(false);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
});

describe("gatherIcpGenerationContext / summarizeIcpGenerationContext", () => {
  it("builds an honest context from real saved fields, 'not provided' for anything missing", async () => {
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);
    const context = await gatherIcpGenerationContext(tenantDb, TENANT_ID, PROJECT_ID);
    expect(context.companyName).toBe("Acme Cloud");
    expect(context.websiteProductsServices).toEqual([]);
    const summary = summarizeIcpGenerationContext(context);
    expect(summary).toContain("Acme Cloud");
    expect(summary).toContain("not available"); // website crawl fields, since no growth_analyses row
    expect(summary).toContain("No ICP profiles exist for this project yet.");
  });

  it("lists existing ICP names so the model is told not to duplicate them", async () => {
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, { rowCount: 1, rows: [{ name: "Enterprise Retail" }] }]);
    const context = await gatherIcpGenerationContext(tenantDb, TENANT_ID, PROJECT_ID);
    const summary = summarizeIcpGenerationContext(context);
    expect(summary).toContain("Enterprise Retail");
    expect(summary).toContain("do not duplicate");
  });
});

describe("generateIcpCandidates", () => {
  it("returns not_configured honestly without calling the provider's complete()", async () => {
    const provider = mockProvider({ isConfigured: false });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 3);
    expect(result.status).toBe("not_configured");
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("returns budget_exceeded without calling the provider", async () => {
    const provider = mockProvider();
    getLlmProviderMock.mockReturnValue(provider);
    isLlmBudgetExceededMock.mockResolvedValue(true);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 3);
    expect(result.status).toBe("budget_exceeded");
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("returns ok with a validated candidate array and records real token usage", async () => {
    const provider = mockProvider();
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 1);
    expect(result.status).toBe("ok");
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates?.[0].name).toBe("Mid-Market SaaS Engineering Teams");
    expect(result.modelUsed).toBe("claude-sonnet");
    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      tenantDb,
      TENANT_ID,
      PROJECT_ID,
      expect.objectContaining({ inputTokens: 500, outputTokens: 300 }),
      expect.objectContaining({ feature: "icp_generation" }),
    );
  });

  it("retries once on invalid JSON, then succeeds", async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({ text: "not json at all", inputTokens: 100, outputTokens: 50, model: "claude-sonnet" })
      .mockResolvedValueOnce({ text: JSON.stringify([VALID_CANDIDATE]), inputTokens: 200, outputTokens: 150, model: "claude-sonnet" });
    const provider = mockProvider({ complete });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 1);
    expect(result.status).toBe("ok");
    expect(complete).toHaveBeenCalledTimes(2);
    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      tenantDb,
      TENANT_ID,
      PROJECT_ID,
      expect.objectContaining({ inputTokens: 300, outputTokens: 200 }),
      expect.anything(),
    );
  });

  it("returns an honest error (never a fabricated candidate) when both attempts fail to parse", async () => {
    const complete = vi.fn().mockResolvedValue({ text: "still not json", inputTokens: 10, outputTokens: 5, model: "claude-sonnet" });
    const provider = mockProvider({ complete });
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 1);
    expect(result.status).toBe("error");
    expect(result.candidates).toBeNull();
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("never requests more than MAX_ICP_QUANTITY even if asked", async () => {
    const provider = mockProvider();
    getLlmProviderMock.mockReturnValue(provider);
    const tenantDb = buildTenantDb([PROFILE_ROW, NO_ANALYSIS, NO_EXISTING_ICPS]);

    const result = await generateIcpCandidates(tenantDb as never, TENANT_ID, PROJECT_ID, 99);
    expect(result.requestedQuantity).toBe(5);
  });
});
