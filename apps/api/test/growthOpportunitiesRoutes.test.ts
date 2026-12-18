import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

const { growthOpportunitiesRouter } = await import("../src/routes/growthOpportunities.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/growth-opportunities", growthOpportunitiesRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const OPPORTUNITY_1 = "55555555-5555-5555-5555-555555555555";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "owner") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function mockProjectExists() {
  return { rowCount: 1, rows: [{}] };
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

describe("POST /growth-opportunities/generate", () => {
  it("reports zero, honestly, when this project has no real content gaps, conversion issues or research findings yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rows: [] }, // growth_analyses select
      undefined, // SAVEPOINT (market_research_findings runOptional)
      { rowCount: 0, rows: [] },
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/generate`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.opportunitiesUpserted).toBe(0);
    expect(res.body.message).toMatch(/no real content gaps/i);
  });

  it("maps real content gaps and conversion opportunities into persisted, upserted records", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      {
        rows: [
          {
            content_gaps: [{ competitorName: "Acme", gapKeywords: ["catering", "delivery"] }],
            conversion_opportunities: [{ issueType: "broken_link", url: "https://site.com/a", detail: "A broken link", severity: "high" }],
            recommended_icp: { industries: [], geographies: [], segments: [], rationale: "" },
          },
        ],
      },
      undefined, // SAVEPOINT
      { rowCount: 0, rows: [] }, // market_research_findings
      undefined, // RELEASE SAVEPOINT
      { rowCount: 1, rows: [] }, // upsert 1 (keyword_gap)
      { rowCount: 1, rows: [] }, // upsert 2 (conversion_improvement)
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/generate`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.opportunitiesUpserted).toBe(2);
  });

  it("404s when the project doesn't belong to the authenticated tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/generate`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});

describe("GET /growth-opportunities", () => {
  it("returns persisted opportunities", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      undefined, // SAVEPOINT
      { rowCount: 1, rows: [{ id: OPPORTUNITY_1, title: "Close the keyword gap with Acme", status: "pending" }] },
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.opportunities).toHaveLength(1);
  });
});

describe("PATCH /growth-opportunities/:id", () => {
  it("transitions status only on an explicit human action, never automatically", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: OPPORTUNITY_1, status: "accepted" }] },
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/${OPPORTUNITY_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "accepted" });

    expect(res.status).toBe(200);
    expect(res.body.opportunity.status).toBe("accepted");
  });

  it("404s on an unknown opportunity id", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/${OPPORTUNITY_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "dismissed" });

    expect(res.status).toBe(404);
  });

  it("rejects an invalid status value", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists()]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/growth-opportunities/${OPPORTUNITY_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ status: "bogus" });

    expect(res.status).toBe(400);
  });
});
