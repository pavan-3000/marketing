import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

// This environment may have real search-provider credentials in .env — mock
// the manager factory directly so this test is deterministic and never
// makes a real network call, same convention as discoverySourceSetup.test.ts
// mocking resolveApolloApiKey/env.tavilyApiKey for the same reason.
const { SearchProviderManager } = await import("../src/lib/searchProviderManager.js");
const getCompetitorSearchProvidersMock = vi.fn();
const getAllCompetitorSearchProviderStatusesMock = vi.fn(() => [{ provider: "tavily", status: "not_configured" as const }]);
vi.mock("../src/lib/searchProviderManager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/searchProviderManager.js")>();
  return {
    ...actual,
    getCompetitorSearchProviders: () => getCompetitorSearchProvidersMock(),
    getAllCompetitorSearchProviderStatuses: () => getAllCompetitorSearchProviderStatusesMock(),
  };
});

const { marketResearchRouter } = await import("../src/routes/marketResearch.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/market-research", marketResearchRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  getCompetitorSearchProvidersMock.mockReset();
  getCompetitorSearchProvidersMock.mockReturnValue(new SearchProviderManager([])); // no provider configured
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

describe("POST /market-research/run", () => {
  it("requires a real detected industry — 400 when no website analysis has ever run", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists(), { rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/market-research/run`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/website analysis first/i);
  });

  it("runs the real ICP-derived queries, never claiming a successful finding when no provider is configured", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      {
        rows: [
          {
            domain: "acme-restaurants.com",
            recommended_icp: { industries: ["restaurant"], geographies: [], segments: [], rationale: "" },
          },
        ],
      },
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/market-research/run`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.domain).toBe("acme-restaurants.com");
    expect(res.body.queriesRun.length).toBeGreaterThan(0);
    expect(res.body.findingsUpserted).toBe(0);
    expect(
      res.body.queryAttempts.every((a: { attempts: unknown[] }) => a.attempts.length === 0),
    ).toBe(true);
  });

  it("404s when the project doesn't belong to the authenticated tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/market-research/run`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});

describe("GET /market-research", () => {
  it("returns persisted findings plus real provider statuses", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      undefined, // SAVEPOINT
      {
        rowCount: 1,
        rows: [
          {
            id: "f1",
            research_type: "industry_overview",
            query: "restaurant industry overview",
            title: "t",
            summary: "s",
            source: "tavily",
            source_url: "https://a.com",
            confidence: "0.9",
            created_at: "now",
            updated_at: "now",
          },
        ],
      },
      undefined, // RELEASE SAVEPOINT
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/market-research`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.findings).toHaveLength(1);
    expect(res.body.providerStatuses).toEqual([{ provider: "tavily", status: "not_configured" }]);
  });
});
