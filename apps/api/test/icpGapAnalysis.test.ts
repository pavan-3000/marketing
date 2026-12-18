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

const { analyzeIcpOpportunities } = await import("../src/lib/icpGapAnalysis.js");

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const ICP_A = "33333333-3333-3333-3333-333333333333";
const ICP_B = "44444444-4444-4444-4444-444444444444";

function buildTenantDb(responses: unknown[]) {
  const query = vi.fn();
  for (const r of responses) query.mockResolvedValueOnce(r);
  return { query } as never;
}

function mockProvider(overrides: Partial<{ isConfigured: boolean; name: string; complete: ReturnType<typeof vi.fn> }> = {}) {
  return {
    name: overrides.name ?? "anthropic",
    isConfigured: overrides.isConfigured ?? true,
    complete: overrides.complete ?? vi.fn().mockResolvedValue({ text: "[]", inputTokens: 100, outputTokens: 50, model: "claude-sonnet" }),
  };
}

const DUPLICATE_PROFILES = {
  rowCount: 2,
  rows: [
    {
      id: ICP_A,
      name: "Recent Graduates",
      segment: "Recent graduates seeking first full-time job",
      description: "Recent graduates who are looking for their first full-time job after finishing college.",
      firmographics: { industry: "Education" },
      decision_maker_titles: ["Self (individual consumer)"],
      pain_points: ["No work experience"],
      buying_signals: [],
      status: "approved",
    },
    {
      id: ICP_B,
      name: "New Graduates",
      segment: "New graduates seeking first full-time job",
      description: "New graduates who are looking for a first full-time job after finishing college.",
      firmographics: { industry: "Education" },
      decision_maker_titles: ["Self (individual consumer)"],
      pain_points: ["No work experience"],
      buying_signals: [],
      status: "draft",
    },
  ],
};
const ZERO_CONVERSION_ROWS = { rowCount: 2, rows: [ICP_A, ICP_B].map((id, i) => ({
  icp_profile_id: id, icp_profile_name: i === 0 ? "Recent Graduates" : "New Graduates",
  matched_leads: 0, qualified_leads: 0, deals_count: 0, deals_won: 0, deals_lost: 0, won_value: 0,
})) };
const ZERO_DISCOVERY_ROWS = { rowCount: 2, rows: [ICP_A, ICP_B].map((id, i) => ({
  icp_profile_id: id, icp_profile_name: i === 0 ? "Recent Graduates" : "New Graduates",
  prospects_discovered: 0, prospects_verified: 0, prospects_qualified: 0,
})) };

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset().mockResolvedValue(false);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
});

describe("analyzeIcpOpportunities — deterministic core (always computed)", () => {
  it("flags a genuine duplicate pair and a zero-evidence approved ICP, without any LLM configured", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider({ isConfigured: false }));
    const tenantDb = buildTenantDb([DUPLICATE_PROFILES, ZERO_CONVERSION_ROWS, ZERO_DISCOVERY_ROWS]);

    const result = await analyzeIcpOpportunities(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("ok");
    expect(result.source).toBe("deterministic_fallback");
    expect(result.overlapPairs).toHaveLength(1);
    expect(result.overlapPairs[0].classification).toBe("duplicate");

    const mergeRec = result.recommendations.find((r) => r.type === "merge_or_archive");
    expect(mergeRec).toBeDefined();
    expect(mergeRec!.relatedIcpProfileIds.sort()).toEqual([ICP_A, ICP_B].sort());

    // Only the APPROVED one (ICP_A) gets an "insufficient evidence" flag —
    // a draft is expected to have zero evidence, that's not a signal.
    const evidenceRec = result.recommendations.find((r) => r.type === "improve_existing");
    expect(evidenceRec).toBeDefined();
    expect(evidenceRec!.relatedIcpProfileIds).toEqual([ICP_A]);

    expect(getLlmProviderMock).toHaveBeenCalled();
  });

  it("falls back to deterministic findings when the tenant's LLM budget is exceeded", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider({ isConfigured: true }));
    isLlmBudgetExceededMock.mockResolvedValue(true);
    const tenantDb = buildTenantDb([DUPLICATE_PROFILES, ZERO_CONVERSION_ROWS, ZERO_DISCOVERY_ROWS]);

    const result = await analyzeIcpOpportunities(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.source).toBe("deterministic_fallback");
    expect(result.message).toContain("budget");
  });
});

describe("analyzeIcpOpportunities — AI tier", () => {
  function queueGatherContextResponses(base: unknown[]) {
    return [
      ...base,
      { rowCount: 0, rows: [] }, // project_profiles
      { rowCount: 0, rows: [] }, // growth_analyses
      { rowCount: 2, rows: [{ name: "Recent Graduates" }, { name: "New Graduates" }] }, // existing icp names
    ];
  }

  it("returns the LLM's recommendations, sanitizing any hallucinated ICP id it references", async () => {
    const rawLlmOutput = JSON.stringify([
      {
        type: "merge_or_archive",
        title: "Merge Recent Graduates and New Graduates",
        reasoning: "These two describe the same segment with different names.",
        relatedIcpProfileIds: [ICP_A, ICP_B, "not-a-real-id"],
        evidence: ["92% overlap on segment/description"],
      },
    ]);
    getLlmProviderMock.mockReturnValue(mockProvider({ complete: vi.fn().mockResolvedValue({ text: rawLlmOutput, inputTokens: 500, outputTokens: 200, model: "claude-sonnet" }) }));
    const tenantDb = buildTenantDb(queueGatherContextResponses([DUPLICATE_PROFILES, ZERO_CONVERSION_ROWS, ZERO_DISCOVERY_ROWS]));

    const result = await analyzeIcpOpportunities(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("ok");
    expect(result.source).toBe("ai_generated");
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].relatedIcpProfileIds.sort()).toEqual([ICP_A, ICP_B].sort());
    expect(recordLlmUsageMock).toHaveBeenCalled();
  });

  it("falls back to deterministic findings when the LLM call throws", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider({ complete: vi.fn().mockRejectedValue(new Error("network error")) }));
    const tenantDb = buildTenantDb(queueGatherContextResponses([DUPLICATE_PROFILES, ZERO_CONVERSION_ROWS, ZERO_DISCOVERY_ROWS]));

    const result = await analyzeIcpOpportunities(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.source).toBe("deterministic_fallback");
    expect(result.overlapPairs).toHaveLength(1);
  });

  it("falls back to deterministic findings when the LLM's output fails schema validation even after retry", async () => {
    const complete = vi.fn().mockResolvedValue({ text: "not valid json at all", inputTokens: 10, outputTokens: 5, model: "claude-sonnet" });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    const tenantDb = buildTenantDb(queueGatherContextResponses([DUPLICATE_PROFILES, ZERO_CONVERSION_ROWS, ZERO_DISCOVERY_ROWS]));

    const result = await analyzeIcpOpportunities(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.source).toBe("deterministic_fallback");
    expect(complete).toHaveBeenCalledTimes(2); // one retry, same as icpGenerator.ts's pattern
  });
});
