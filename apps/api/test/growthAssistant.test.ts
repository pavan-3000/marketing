import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import type { PoolClient } from "pg";

// growthAssistant.ts is a thin orchestration layer over two already-tested
// services (marketingQa.answerQuestion, agentPlatform's runAgent). Mock both
// at their module boundary — same "unit test the orchestration, not the
// services it calls" convention as replies.test.ts mocking classifyReply's
// dependencies.
const answerQuestionMock = vi.fn();
vi.mock("../src/lib/marketingQa.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/marketingQa.js")>("../src/lib/marketingQa.js");
  return { ...actual, answerQuestion: answerQuestionMock };
});

const runAgentMock = vi.fn();
vi.mock("../src/lib/agentPlatform/core/agentRunner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/agentPlatform/core/agentRunner.js")>(
    "../src/lib/agentPlatform/core/agentRunner.js",
  );
  return { ...actual, runAgent: runAgentMock };
});

const getLlmProviderMock = vi.fn();
vi.mock("../src/lib/llmProvider.js", async () => {
  const actual = await vi.importActual<typeof import("../src/lib/llmProvider.js")>("../src/lib/llmProvider.js");
  return { ...actual, getLlmProvider: getLlmProviderMock };
});

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { routeQuestion } = await import("../src/lib/growthAssistant.js");
const { growthAssistantRouter } = await import("../src/routes/growthAssistant.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

const TENANT_ID = "tenant-1";
const PROJECT_ID = "project-1";

function fakeClient(): PoolClient {
  return {} as unknown as PoolClient;
}

beforeEach(() => {
  answerQuestionMock.mockReset();
  runAgentMock.mockReset();
  getLlmProviderMock.mockReset();
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

describe("routeQuestion", () => {
  it("returns the deterministic answer, tagged 'deterministic', when the question matcher recognizes it — never calling the LLM agent", async () => {
    answerQuestionMock.mockResolvedValueOnce({
      matchedIntent: "lead_count",
      answer: "There are 9 lead(s) in total.",
      llmExplanation: null,
    });

    const result = await routeQuestion(fakeClient(), TENANT_ID, PROJECT_ID, "how many leads do we have");

    expect(result.provenanceType).toBe("deterministic");
    expect(result.matchedIntent).toBe("lead_count");
    expect(result.agentKey).toBeNull();
    expect(result.answer).toBe("There are 9 lead(s) in total.");
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("honestly reports 'unavailable' for an unmatched question when no LLM provider is configured", async () => {
    answerQuestionMock.mockResolvedValueOnce({
      matchedIntent: null,
      answer: "I can't answer that yet. Try asking: how many leads do we have.",
      llmExplanation: null,
    });
    getLlmProviderMock.mockReturnValueOnce({ isConfigured: false });

    const result = await routeQuestion(fakeClient(), TENANT_ID, PROJECT_ID, "what's the weather");

    expect(result.provenanceType).toBe("unavailable");
    expect(result.agentKey).toBeNull();
    expect(result.answer).toMatch(/^I can't answer that yet/);
    expect(runAgentMock).not.toHaveBeenCalled();
  });

  it("falls back to the growth_advisor_llm agent, tagged 'llm_agent', when a provider IS configured and the question is unmatched", async () => {
    answerQuestionMock.mockResolvedValueOnce({
      matchedIntent: null,
      answer: "I can't answer that yet. Try asking: ...",
      llmExplanation: null,
    });
    getLlmProviderMock.mockReturnValueOnce({ isConfigured: true });
    runAgentMock.mockResolvedValueOnce({
      status: "ok",
      output: { summary: "Your top opportunity is re-engaging cold leads from last month." },
      evidence: ["growth_advisor_recommendations row #1"],
      tokensUsed: 120,
    });

    const result = await routeQuestion(fakeClient(), TENANT_ID, PROJECT_ID, "what growth opportunities do we have");

    expect(result.provenanceType).toBe("llm_agent");
    expect(result.agentKey).toBe("growth_advisor_llm");
    expect(result.answer).toBe("Your top opportunity is re-engaging cold leads from last month.");
    expect(result.evidence).toEqual(["growth_advisor_recommendations row #1"]);
    expect(result.tokensUsed).toBe(120);
  });

  it("honestly reports 'unavailable' when the LLM agent's budget is exceeded, never fabricating an answer", async () => {
    answerQuestionMock.mockResolvedValueOnce({ matchedIntent: null, answer: "fallback text", llmExplanation: null });
    getLlmProviderMock.mockReturnValueOnce({ isConfigured: true });
    runAgentMock.mockResolvedValueOnce({ status: "budget_exceeded", output: null, tokensUsed: 0 });

    const result = await routeQuestion(fakeClient(), TENANT_ID, PROJECT_ID, "what should we prioritize this quarter");

    expect(result.provenanceType).toBe("unavailable");
    expect(result.agentKey).toBe("growth_advisor_llm");
    expect(result.answer).toMatch(/budget is already used up/);
  });

  it("always includes the fixed suggested-questions list, matched or not", async () => {
    answerQuestionMock.mockResolvedValueOnce({ matchedIntent: "lead_count", answer: "x", llmExplanation: null });
    const result = await routeQuestion(fakeClient(), TENANT_ID, PROJECT_ID, "how many leads do we have");
    expect(result.suggestedQuestions.length).toBeGreaterThan(0);
    expect(result.suggestedQuestions).toContain("how many leads do we have");
  });
});

describe("POST .../growth-assistant/ask", () => {
  function buildApp() {
    const app = express();
    app.use(express.json());
    app.use("/api/v1/tenants/:tenantId/projects/:projectId/growth-assistant", growthAssistantRouter);
    app.use(errorHandler);
    return app;
  }

  const TENANT_A = "11111111-1111-1111-1111-111111111111";
  const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
  const USER_1 = "user-1";

  function mockMembership(role = "owner") {
    return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
  }
  const projectRow = { rowCount: 1, rows: [{ "?column?": 1 }] };

  it("logs a matched question to the existing marketing_qa_log table with its real intent", async () => {
    answerQuestionMock.mockResolvedValueOnce({
      matchedIntent: "lead_count",
      answer: "There are 3 lead(s) in total.",
      llmExplanation: null,
    });

    for (const r of [...mockMembership(), projectRow, undefined]) queryMock.mockResolvedValueOnce(r);

    const app = buildApp();
    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-assistant/ask`)
      .set("X-Dev-User-Id", USER_1)
      .send({ question: "how many leads do we have" });

    expect(res.status).toBe(200);
    expect(res.body.provenanceType).toBe("deterministic");
    expect(res.body.answer).toBe("There are 3 lead(s) in total.");

    const insertCall = queryMock.mock.calls.find(([sql]: [string]) => sql.includes("INSERT INTO marketing_qa_log"));
    expect(insertCall![1]).toEqual([
      TENANT_A,
      PROJECT_1,
      USER_1,
      "how many leads do we have",
      "lead_count",
      "There are 3 lead(s) in total.",
    ]);
  });

  it("logs an llm_agent-answered question as 'agent:<key>' so existing qa-log readers still see a real value", async () => {
    answerQuestionMock.mockResolvedValueOnce({ matchedIntent: null, answer: "fallback", llmExplanation: null });
    getLlmProviderMock.mockReturnValueOnce({ isConfigured: true });
    runAgentMock.mockResolvedValueOnce({
      status: "ok",
      output: { summary: "Here's your growth summary." },
      evidence: [],
      tokensUsed: 50,
    });

    for (const r of [...mockMembership(), projectRow, undefined]) queryMock.mockResolvedValueOnce(r);

    const app = buildApp();
    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-assistant/ask`)
      .set("X-Dev-User-Id", USER_1)
      .send({ question: "what should our growth strategy be" });

    expect(res.status).toBe(200);
    expect(res.body.provenanceType).toBe("llm_agent");

    const insertCall = queryMock.mock.calls.find(([sql]: [string]) => sql.includes("INSERT INTO marketing_qa_log"));
    expect(insertCall![1][4]).toBe("agent:growth_advisor_llm");
  });

  it("rejects an empty question with a 400 before touching the database", async () => {
    for (const r of [...mockMembership(), projectRow]) queryMock.mockResolvedValueOnce(r);
    const app = buildApp();
    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-assistant/ask`)
      .set("X-Dev-User-Id", USER_1)
      .send({ question: "" });
    expect(res.status).toBe(400);
  });
});
