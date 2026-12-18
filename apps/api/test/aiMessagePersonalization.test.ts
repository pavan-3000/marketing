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

const { generatePersonalizedDraft } = await import("../src/lib/aiMessagePersonalization.js");

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";

const EVIDENCE = {
  summary: "Strong ICP fit with recent hiring signal",
  facts: ["Buying signal: hiring_surge signal: posted 5 engineering roles (high confidence)", "Matches the 'Mid-Market SaaS' ICP (82% fit)"],
};

function mockProvider(overrides: Partial<{ isConfigured: boolean; name: string; complete: ReturnType<typeof vi.fn> }> = {}) {
  return {
    isConfigured: overrides.isConfigured ?? true,
    name: overrides.name ?? "gemini",
    complete: overrides.complete ?? vi.fn(),
  };
}

function fakeClient() {
  return {} as PoolClient;
}

const VALID_RESPONSE = {
  messageType: "first_contact",
  angle: "buying_signal",
  angleRationale: "They are actively hiring engineers, matching the detected buying signal.",
  variants: [
    {
      channel: "email",
      subject: "Quick note on your hiring push",
      body: "Hi there,\n\nNoticed you posted 5 engineering roles recently. Would you be open to a quick chat?\n\nBest,\n[Your name]",
      groundedOn: ["posted 5 engineering roles (high confidence)"],
    },
    { channel: "whatsapp", subject: null, body: "Hi! Saw you're hiring engineers — mind if I share more?", groundedOn: ["hiring_surge"] },
    { channel: "call_script", subject: null, body: "Opening: intro.\nValue point: hiring surge detected.", groundedOn: [] },
    { channel: "linkedin_note", subject: null, body: "Hi — saw your hiring push, would love to connect.", groundedOn: [] },
  ],
};

beforeEach(() => {
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset();
  recordLlmUsageMock.mockReset();
  recordLlmUsageMock.mockResolvedValue({ estimatedCostUsd: 0, note: "", inputTokens: 0, outputTokens: 0 });
});

describe("generatePersonalizedDraft", () => {
  it("returns not_configured when no LLM provider is configured, without calling complete()", async () => {
    const complete = vi.fn();
    getLlmProviderMock.mockReturnValue(mockProvider({ isConfigured: false, complete }));

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("not_configured");
    expect(result.variants).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it("returns budget_exceeded when the tenant's monthly LLM budget is used up, without calling complete()", async () => {
    const complete = vi.fn();
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    isLlmBudgetExceededMock.mockResolvedValue(true);

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("budget_exceeded");
    expect(complete).not.toHaveBeenCalled();
  });

  it("returns ok with all 4 channel variants when the LLM output is valid and every groundedOn citation matches real evidence", async () => {
    const complete = vi.fn().mockResolvedValue({
      text: JSON.stringify(VALID_RESPONSE),
      inputTokens: 100,
      outputTokens: 50,
      model: "gemini-2.5-flash-lite",
    });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    isLlmBudgetExceededMock.mockResolvedValue(false);

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("ok");
    expect(result.variants).toHaveLength(4);
    expect(new Set(result.variants!.map((v) => v.channel))).toEqual(new Set(["email", "whatsapp", "call_script", "linkedin_note"]));
    expect(complete).toHaveBeenCalledTimes(1);
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a fabricated groundedOn citation (not present in the real evidence) and retries once, then returns error if still invalid", async () => {
    const fabricated = {
      ...VALID_RESPONSE,
      variants: VALID_RESPONSE.variants.map((v, i) =>
        i === 0 ? { ...v, groundedOn: ["Acme just raised a $50M Series C"] } : v,
      ),
    };
    const complete = vi
      .fn()
      .mockResolvedValueOnce({ text: JSON.stringify(fabricated), inputTokens: 50, outputTokens: 30, model: "gemini-2.5-flash-lite" })
      .mockResolvedValueOnce({ text: JSON.stringify(fabricated), inputTokens: 50, outputTokens: 30, model: "gemini-2.5-flash-lite" });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    isLlmBudgetExceededMock.mockResolvedValue(false);

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("error");
    expect(result.variants).toBeNull();
    expect(complete).toHaveBeenCalledTimes(2); // one corrective retry, then give up
  });

  it("succeeds on the corrective retry after an initial parse failure", async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce({ text: "not json", inputTokens: 20, outputTokens: 5, model: "gemini-2.5-flash-lite" })
      .mockResolvedValueOnce({ text: JSON.stringify(VALID_RESPONSE), inputTokens: 80, outputTokens: 40, model: "gemini-2.5-flash-lite" });
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    isLlmBudgetExceededMock.mockResolvedValue(false);

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("ok");
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("returns error (never throws) when the provider call itself throws", async () => {
    const complete = vi.fn().mockRejectedValue(new Error("network down"));
    getLlmProviderMock.mockReturnValue(mockProvider({ complete }));
    isLlmBudgetExceededMock.mockResolvedValue(false);

    const result = await generatePersonalizedDraft(fakeClient(), TENANT_ID, PROJECT_ID, EVIDENCE, {
      recipientName: "Jane",
      companyName: "Acme",
      messageType: "first_contact",
    });

    expect(result.status).toBe("error");
    expect(result.variants).toBeNull();
  });
});
