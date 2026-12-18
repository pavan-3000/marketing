import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PoolClient } from "pg";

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

const getEmailProviderMock = vi.fn();
vi.mock("../src/lib/emailProvider.js", () => ({
  getEmailProvider: () => getEmailProviderMock(),
}));

class FakeNotConfiguredError extends Error {}
const getWhatsAppProviderForTenantMock = vi.fn();
vi.mock("../src/lib/channelProviders.js", () => ({
  getWhatsAppProviderForTenant: (...args: unknown[]) => getWhatsAppProviderForTenantMock(...args),
  NotConfiguredError: FakeNotConfiguredError,
}));

const loadLeadEvidenceMock = vi.fn();
vi.mock("../src/lib/leadEvidence.js", () => ({
  loadLeadEvidence: (...args: unknown[]) => loadLeadEvidenceMock(...args),
}));

const { generateOutreachStrategy } = await import("../src/lib/outreachStrategist.js");

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const PROJECT_ID = "22222222-2222-2222-2222-222222222222";
const ORG_ID = "33333333-3333-3333-3333-333333333333";

function mockProvider(overrides: Partial<{ isConfigured: boolean; name: string; complete: ReturnType<typeof vi.fn> }> = {}) {
  return {
    isConfigured: overrides.isConfigured ?? true,
    name: overrides.name ?? "gemini",
    complete: overrides.complete ?? vi.fn(),
  };
}

function buildTenantDb(queryResponses: unknown[]) {
  const query = vi.fn();
  for (const r of queryResponses) query.mockResolvedValueOnce(r);
  return { query } as unknown as PoolClient;
}

const PROFILE_ROW = { rowCount: 1, rows: [{ company_name: "Acme Cloud", industry: "SaaS", value_proposition: "Automate deploys" }] };
const ICP_ROW = { rowCount: 1, rows: [{ id: "icp-1", name: "Mid-Market SaaS", pain_points: ["Slow deploys"] }] };
const PERFORMANCE_ROW = { rowCount: 1, rows: [{ eligible: "10", replied: "4", qualifying: "2" }] };

const CANDIDATE_ROW = {
  organization_id: ORG_ID,
  company_name: "Acme Cloud",
  domain: "acme.example",
  icp_profile_id: "icp-1",
  icp_profile_name: "Mid-Market SaaS",
  icp_pain_points: ["Slow deploys"],
  icp_match_score: 82,
  lead_score: 70,
  company_reason: "Company \"Acme Cloud\" (acme.example) was confirmed by a real source and has a verifiable domain.",
  decision_maker_reason: "1 relevant decision-maker candidate(s) found via apollo.",
  contact_reason: "A verified contact (Jane Doe) is on file with a verified email or phone.",
  best_contact_classification: "decision_maker",
  best_contact_classification_reason: "Title 'VP Engineering' matches decision-maker patterns.",
  contacts: [{ name: "Jane Doe", title: "VP Engineering", email: "jane@acme.example", phone: null, roleClassification: { category: "decision_maker" } }],
  promoted_lead_id: null,
  lead_email: null,
  last_contacted_at: null,
};

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset();
  recordLlmUsageMock.mockReset();
  recordLlmUsageMock.mockResolvedValue({ estimatedCostUsd: 0, note: "", inputTokens: 0, outputTokens: 0 });
  getEmailProviderMock.mockReset();
  getEmailProviderMock.mockReturnValue({ name: "smtp" });
  getWhatsAppProviderForTenantMock.mockReset();
  getWhatsAppProviderForTenantMock.mockRejectedValue(new FakeNotConfiguredError("not configured"));
  loadLeadEvidenceMock.mockReset();
});

describe("generateOutreachStrategy", () => {
  it("returns a real-data deterministic ranking (never an LLM-shaped guess) when no LLM provider is configured", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider({ isConfigured: false }));
    const tenantDb = buildTenantDb([PROFILE_ROW, ICP_ROW, PERFORMANCE_ROW, { rowCount: 1, rows: [CANDIDATE_ROW] }]);

    const result = await generateOutreachStrategy(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("not_configured");
    expect(result.method).toBe("deterministic_fallback");
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].organizationId).toBe(ORG_ID);
    expect(result.recommendations[0].recommendedChannel).toBe("email");
    expect(result.performance.eligibleContactedContacts).toBe(10);
    expect(result.performance.qualifyingReplyContacts).toBe(2);
    expect(result.performance.replyRate).toBeCloseTo(0.2);
  });

  it("returns budget_exceeded with the same real-data ranking when the tenant's monthly LLM budget is used up", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider());
    isLlmBudgetExceededMock.mockResolvedValue(true);
    const tenantDb = buildTenantDb([PROFILE_ROW, ICP_ROW, PERFORMANCE_ROW, { rowCount: 1, rows: [CANDIDATE_ROW] }]);

    const result = await generateOutreachStrategy(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("budget_exceeded");
    expect(result.method).toBe("deterministic_fallback");
    expect(result.recommendations).toHaveLength(1);
  });

  it("returns ok with the LLM's recommendation when every organizationId/channel/evidenceCitation is real", async () => {
    isLlmBudgetExceededMock.mockResolvedValue(false);
    const validResponse = {
      recommendations: [
        {
          organizationId: ORG_ID,
          recommendedChannel: "email",
          angle: "icp_fit",
          rationale: "Acme Cloud matches the Mid-Market SaaS ICP with a verified decision-maker contact.",
          evidenceCitations: ["Matches the 'Mid-Market SaaS' ICP (82% fit)."],
          followUpAction: "Enroll in the standard first-contact sequence and follow up in 5 business days if no reply.",
        },
      ],
      overallStrategyNote: "Focus on verified decision-makers at ICP-matched accounts with no prior outreach.",
    };
    const complete = vi.fn().mockResolvedValue({ text: JSON.stringify(validResponse), inputTokens: 200, outputTokens: 100, model: "gemini-2.5-flash-lite" });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    const tenantDb = buildTenantDb([PROFILE_ROW, ICP_ROW, PERFORMANCE_ROW, { rowCount: 1, rows: [CANDIDATE_ROW] }]);

    const result = await generateOutreachStrategy(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("ok");
    expect(result.method).toBe("ai");
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].contactName).toBe("Jane Doe");
    expect(result.recommendations[0].contactClassification).toBe("decision_maker");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("rejects a recommendation for an organizationId not in the real candidate list, retries once, then falls back to the deterministic ranking", async () => {
    isLlmBudgetExceededMock.mockResolvedValue(false);
    const fabricatedResponse = {
      recommendations: [
        {
          organizationId: "99999999-9999-9999-9999-999999999999",
          recommendedChannel: "email",
          angle: "icp_fit",
          rationale: "Invented.",
          evidenceCitations: [],
          followUpAction: "Follow up.",
        },
      ],
      overallStrategyNote: "Invented strategy.",
    };
    const complete = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify(fabricatedResponse), inputTokens: 50, outputTokens: 30, model: "gemini-2.5-flash-lite" })
      .mockResolvedValueOnce({ text: JSON.stringify(fabricatedResponse), inputTokens: 50, outputTokens: 30, model: "gemini-2.5-flash-lite" });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    const tenantDb = buildTenantDb([PROFILE_ROW, ICP_ROW, PERFORMANCE_ROW, { rowCount: 1, rows: [CANDIDATE_ROW] }]);

    const result = await generateOutreachStrategy(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("error");
    expect(result.method).toBe("deterministic_fallback");
    expect(result.recommendations).toHaveLength(1);
    expect(result.recommendations[0].organizationId).toBe(ORG_ID);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("returns an empty, honest result (not a deterministic guess) when there are no qualified prospects yet", async () => {
    getLlmProviderMock.mockReturnValue(mockProvider());
    const tenantDb = buildTenantDb([PROFILE_ROW, ICP_ROW, PERFORMANCE_ROW, { rowCount: 0, rows: [] }]);

    const result = await generateOutreachStrategy(tenantDb, TENANT_ID, PROJECT_ID);

    expect(result.status).toBe("ok");
    expect(result.recommendations).toHaveLength(0);
    expect(result.readiness.qualifiedProspectsAvailable).toBe(false);
  });
});
