import { describe, it, expect, vi, beforeEach } from "vitest";

const recommendNextActionsMock = vi.fn();
vi.mock("../src/lib/nextBestAction.js", () => ({ recommendNextActions: (...args: unknown[]) => recommendNextActionsMock(...args) }));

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

const { getMarketingAdvisorResponse } = await import("../src/lib/marketingAdvisor.js");

type QueryResponder = (sql: string, params: unknown[]) => unknown;

function buildQueryMock(rules: Array<[string, QueryResponder | unknown]>) {
  return vi.fn(async (sql: string, params: unknown[] = []) => {
    for (const [pattern, response] of rules) {
      if (sql.includes(pattern)) {
        if (typeof response === "function") return (response as QueryResponder)(sql, params);
        return response;
      }
    }
    return { rowCount: 0, rows: [] };
  });
}

const TENANT_1 = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";

beforeEach(() => {
  recommendNextActionsMock.mockReset();
  getLlmProviderMock.mockReset();
  getLlmProviderMock.mockReturnValue({ name: "not_configured", isConfigured: false, complete: vi.fn() });
  isLlmBudgetExceededMock.mockReset();
  isLlmBudgetExceededMock.mockResolvedValue(false);
  recordLlmUsageMock.mockReset();
});

describe("getMarketingAdvisorResponse", () => {
  it("returns an honest, fully-empty deterministic narrative when this project has no real marketing activity at all", async () => {
    recommendNextActionsMock.mockResolvedValue([]);
    const tenantDb = { query: buildQueryMock([]) } as unknown as import("pg").PoolClient;

    const result = await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(result.narrative.source).toBe("deterministic_fallback");
    expect(result.facts.nextBestActions).toEqual([]);
    expect(result.facts.pendingCampaignApprovals).toBe(0);
  });

  it("aggregates real counts from campaigns/content/segments/workflow tables into the deterministic narrative when no LLM is configured", async () => {
    recommendNextActionsMock.mockResolvedValue(["3 lead(s) scored above 70 have not been contacted yet."]);
    const tenantDb = {
      query: buildQueryMock([
        ["FROM campaigns", { rows: [{ count: 2 }] }],
        ["FROM content_calendar_items", { rows: [{ count: 5 }] }],
        ["FROM audience_segment_memberships", { rows: [{ segment_key: "high_intent_leads", count: 4 }] }],
        ["FROM workflow_definitions", { rows: [{ count: 1 }] }],
        ["FROM workflow_executions", { rows: [{ count: 2 }] }],
      ]),
    } as unknown as import("pg").PoolClient;

    const result = await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(result.narrative.source).toBe("deterministic_fallback");
    expect(result.narrative.text).toContain("not been contacted yet");
    expect(result.narrative.text).toContain("2 campaign(s)");
    expect(result.facts.pendingCampaignApprovals).toBe(2);
    expect(result.facts.pendingContentItems).toBe(5);
    expect(result.facts.activeWorkflowAutomations).toBe(1);
  });

  it("uses a real, grounded LLM narrative when configured, never inventing a fact absent from the real facts object", async () => {
    recommendNextActionsMock.mockResolvedValue(["Review the priority queue."]);
    const completeMock = vi.fn().mockResolvedValue({ text: "Focus on your 2 pending campaigns first." });
    getLlmProviderMock.mockReturnValue({ name: "anthropic", isConfigured: true, complete: completeMock });
    const tenantDb = {
      query: buildQueryMock([["FROM campaigns", { rows: [{ count: 2 }] }]]),
    } as unknown as import("pg").PoolClient;

    const result = await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(result.narrative.source).toBe("ai_generated");
    expect(result.narrative.text).toBe("Focus on your 2 pending campaigns first.");
    expect(completeMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to the deterministic narrative when the LLM call fails", async () => {
    recommendNextActionsMock.mockResolvedValue(["Review the priority queue."]);
    getLlmProviderMock.mockReturnValue({ name: "anthropic", isConfigured: true, complete: vi.fn().mockRejectedValue(new Error("timeout")) });
    const tenantDb = { query: buildQueryMock([]) } as unknown as import("pg").PoolClient;

    const result = await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(result.narrative.source).toBe("deterministic_fallback");
    expect(result.narrative.text).toContain("Review the priority queue");
  });

  it("falls back to the deterministic narrative, without calling the provider, when this tenant's LLM budget is exceeded", async () => {
    recommendNextActionsMock.mockResolvedValue(["Review the priority queue."]);
    const complete = vi.fn();
    getLlmProviderMock.mockReturnValue({ name: "anthropic", isConfigured: true, complete });
    isLlmBudgetExceededMock.mockResolvedValue(true);
    const tenantDb = { query: buildQueryMock([]) } as unknown as import("pg").PoolClient;

    const result = await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(complete).not.toHaveBeenCalled();
    expect(result.narrative.source).toBe("deterministic_fallback");
    expect(isLlmBudgetExceededMock).toHaveBeenCalledWith(tenantDb, TENANT_1);
  });

  it("records real token usage via recordLlmUsage on a successful provider call", async () => {
    recommendNextActionsMock.mockResolvedValue(["Review the priority queue."]);
    getLlmProviderMock.mockReturnValue({
      name: "anthropic",
      isConfigured: true,
      complete: vi.fn(async () => ({ text: "A real recommendation.", inputTokens: 30, outputTokens: 15 })),
    });
    const tenantDb = { query: buildQueryMock([]) } as unknown as import("pg").PoolClient;

    await getMarketingAdvisorResponse(tenantDb, TENANT_1, PROJECT_1);

    expect(recordLlmUsageMock).toHaveBeenCalledWith(
      tenantDb,
      TENANT_1,
      PROJECT_1,
      { text: "A real recommendation.", inputTokens: 30, outputTokens: 15 },
      { feature: "marketing_advisor" },
    );
  });
});
