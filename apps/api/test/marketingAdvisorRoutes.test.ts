import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

const getMarketingAdvisorResponseMock = vi.fn();
vi.mock("../src/lib/marketingAdvisor.js", () => ({
  getMarketingAdvisorResponse: (...args: unknown[]) => getMarketingAdvisorResponseMock(...args),
}));

const { marketingAdvisorRouter } = await import("../src/routes/marketingAdvisor.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/marketing-advisor", marketingAdvisorRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  getMarketingAdvisorResponseMock.mockReset();
});

function mockMembership(role = "owner") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

describe("GET /marketing-advisor", () => {
  it("returns the real aggregated facts + narrative", async () => {
    getMarketingAdvisorResponseMock.mockResolvedValue({
      facts: { nextBestActions: [], pendingCampaignApprovals: 0, pendingContentItems: 0, segmentCounts: [], activeWorkflowAutomations: 0, recentWorkflowExecutions7d: 0 },
      narrative: { text: "No activity yet.", source: "deterministic_fallback" },
    });
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/marketing-advisor`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.narrative.source).toBe("deterministic_fallback");
  });

  it("404s when the project doesn't belong to the authenticated tenant (tenant isolation)", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_1}/marketing-advisor`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
    expect(getMarketingAdvisorResponseMock).not.toHaveBeenCalled();
  });
});
