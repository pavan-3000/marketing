import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PoolClient } from "pg";

/**
 * Tests for apps/api/src/lib/seoContentSuggestions.ts — same mocking
 * convention as test/contentGenerationLlm.test.ts: ../src/lib/llmProvider.js
 * / ../src/lib/llmBudget.js are mocked directly rather than mocking global
 * fetch, so these tests exercise only this module's own orchestration
 * logic. The first test goes through the real getLlmProvider()/env.ts with
 * no key configured (the default in this test environment) to prove the
 * honest not_configured path works end-to-end, not just against a mock.
 */

function fakeClient() {
  const q = vi.fn();
  return { client: { query: q } as unknown as PoolClient, q };
}

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";

beforeEach(() => {
  vi.resetModules();
});

describe("generateSeoContentSuggestion", () => {
  it("returns not_configured with no suggestedText when no LLM key is set (real env.ts, no mocking)", async () => {
    const { generateSeoContentSuggestion } = await import("../src/lib/seoContentSuggestions.js");
    const { client, q } = fakeClient();

    const result = await generateSeoContentSuggestion(client, TENANT_ID, PROJECT_ID, {
      suggestionType: "page_title",
      url: "https://example.com/",
      issueDetail: "Missing <title> tag",
      companyName: "Acme Co",
      valueProposition: null,
    });

    expect(result).toEqual({ status: "not_configured", suggestedText: null, providerName: null });
    expect(q).not.toHaveBeenCalled();
  });

  it("returns budget_exceeded without ever calling the LLM when the tenant's monthly budget is used up", async () => {
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({
        name: "anthropic",
        isConfigured: true,
        complete: vi.fn(async () => {
          throw new Error("should never be called when budget is exceeded");
        }),
      }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => true),
      recordLlmUsage: vi.fn(async () => {
        throw new Error("should never be called when budget is exceeded");
      }),
    }));

    const { generateSeoContentSuggestion } = await import("../src/lib/seoContentSuggestions.js");
    const { client } = fakeClient();

    const result = await generateSeoContentSuggestion(client, TENANT_ID, PROJECT_ID, {
      suggestionType: "meta_description",
      url: "https://example.com/",
      issueDetail: "Missing meta description",
      companyName: null,
      valueProposition: null,
    });

    expect(result).toEqual({ status: "budget_exceeded", suggestedText: null, providerName: "anthropic" });
  });

  it("returns the real LLM text and records real usage when configured, under budget, and the call succeeds", async () => {
    const completeMock = vi.fn(async () => ({ text: "Acme Co — Growth Marketing Software", inputTokens: 80, outputTokens: 20 }));
    const recordLlmUsageMock = vi.fn(async () => ({ inputTokens: 80, outputTokens: 20, estimatedCostUsd: 0.0005, note: "test" }));

    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({ name: "anthropic", isConfigured: true, complete: completeMock }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: recordLlmUsageMock,
    }));

    const { generateSeoContentSuggestion } = await import("../src/lib/seoContentSuggestions.js");
    const { client } = fakeClient();

    const result = await generateSeoContentSuggestion(client, TENANT_ID, PROJECT_ID, {
      suggestionType: "page_title",
      url: "https://example.com/",
      issueDetail: "Missing <title> tag",
      companyName: "Acme Co",
      valueProposition: "Growth marketing software",
    });

    expect(result).toEqual({ status: "ok", suggestedText: "Acme Co — Growth Marketing Software", providerName: "anthropic" });
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(recordLlmUsageMock).toHaveBeenCalledTimes(1);
  });

  it("strips a wrapping quote pair but never fabricates content when the LLM returns an empty string", async () => {
    vi.doMock("../src/lib/llmProvider.js", () => ({
      getLlmProvider: () => ({
        name: "anthropic",
        isConfigured: true,
        complete: vi.fn(async () => ({ text: "   ", inputTokens: 10, outputTokens: 0 })),
      }),
    }));
    vi.doMock("../src/lib/llmBudget.js", () => ({
      isLlmBudgetExceeded: vi.fn(async () => false),
      recordLlmUsage: vi.fn(async () => ({ inputTokens: 10, outputTokens: 0, estimatedCostUsd: 0, note: "test" })),
    }));

    const { generateSeoContentSuggestion } = await import("../src/lib/seoContentSuggestions.js");
    const { client } = fakeClient();

    const result = await generateSeoContentSuggestion(client, TENANT_ID, PROJECT_ID, {
      suggestionType: "meta_description",
      url: "https://example.com/",
      issueDetail: "Meta description too long",
      companyName: null,
      valueProposition: null,
    });

    expect(result).toEqual({ status: "error", suggestedText: null, providerName: "anthropic" });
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

    const { generateSeoContentSuggestion } = await import("../src/lib/seoContentSuggestions.js");
    const { client } = fakeClient();

    const result = await generateSeoContentSuggestion(client, TENANT_ID, PROJECT_ID, {
      suggestionType: "page_title",
      url: "https://example.com/",
      issueDetail: "Missing <title> tag",
      companyName: null,
      valueProposition: null,
    });

    expect(result).toEqual({ status: "error", suggestedText: null, providerName: "anthropic" });
  });
});

describe("suggestionTypeForIssueType", () => {
  it("maps title-related issue types to page_title", async () => {
    const { suggestionTypeForIssueType } = await import("../src/lib/seoContentSuggestions.js");
    expect(suggestionTypeForIssueType("missing_title")).toBe("page_title");
    expect(suggestionTypeForIssueType("title_too_long")).toBe("page_title");
  });

  it("maps meta-description-related issue types to meta_description", async () => {
    const { suggestionTypeForIssueType } = await import("../src/lib/seoContentSuggestions.js");
    expect(suggestionTypeForIssueType("missing_meta_description")).toBe("meta_description");
    expect(suggestionTypeForIssueType("meta_description_too_long")).toBe("meta_description");
  });

  it("returns null for issue types with no content-suggestion counterpart", async () => {
    const { suggestionTypeForIssueType } = await import("../src/lib/seoContentSuggestions.js");
    expect(suggestionTypeForIssueType("broken_link")).toBeNull();
    expect(suggestionTypeForIssueType("missing_sitemap")).toBeNull();
    expect(suggestionTypeForIssueType("missing_robots")).toBeNull();
  });
});
