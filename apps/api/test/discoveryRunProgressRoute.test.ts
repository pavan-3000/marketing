import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as icpApprovalAndDiscoveryAutomation.test.ts: fake the
// pg pool so these are true unit tests with no real Postgres.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
  withTenantContext: vi.fn(async (_tenantId: string, fn: (client: { query: typeof queryMock }) => unknown) => fn({ query: vi.fn() })),
}));

const { discoveryAutomationRouter } = await import("../src/routes/discoveryAutomation.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/discovery-automation", discoveryAutomationRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const RUN_1 = "44444444-4444-4444-4444-444444444444";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "owner") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

const RUN_ROW = {
  id: RUN_1,
  tenant_id: TENANT_A,
  project_id: PROJECT_1,
  icp_profile_id: "icp-1",
  icp_profile_name: "Engineering College Placement Officers",
  week_start_date: "2026-01-05",
  status: "running",
  organizations_discovered: 0,
  organizations_qualified: 0,
  error_message: null,
  started_at: "2026-01-05T06:00:00.000Z",
  updated_at: "2026-01-05T06:05:00.000Z",
  completed_at: null,
  // A real, recent heartbeat (relative to the actual clock, not a fixed
  // historical date) — isRunStale() compares against real Date.now(), so a
  // hardcoded past timestamp would always read as stale regardless of this
  // test's own intent.
  last_heartbeat_at: new Date().toISOString(),
};

describe("GET /discovery-automation/runs/:runId/progress", () => {
  it("404s when the run doesn't belong to this project/tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [] }, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/runs/${RUN_1}/progress`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });

  it("returns a real, derived progress snapshot for an in-progress run, never a fabricated percentage", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] }, // assertProjectInTenant
      { rowCount: 1, rows: [RUN_ROW] }, // run row
      {
        rowCount: 2,
        rows: [
          {
            stage: "discovery_source_attempt",
            status: "succeeded",
            organization_id: null,
            detail: { sourceName: "Tavily", connectorType: "licensed_api", outcome: "success", durationMs: 800 },
            error_message: null,
            started_at: "2026-01-05T06:00:00.000Z",
            completed_at: "2026-01-05T06:00:01.000Z",
          },
          {
            stage: "company_verification",
            status: "succeeded",
            organization_id: "org-1",
            detail: { status: "verified" },
            error_message: null,
            started_at: "2026-01-05T06:01:00.000Z",
            completed_at: "2026-01-05T06:01:05.000Z",
          },
        ],
      }, // stage rows
      { rowCount: 1, rows: [{ id: "org-1", name: "Acme Robotics" }] }, // organization names
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/runs/${RUN_1}/progress`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.run.status).toBe("running");
    expect(res.body.run.icpProfileName).toBe("Engineering College Placement Officers");
    expect(res.body.stale).toBe(false);
    expect(res.body.currentStage).toBe("verifying_companies");
    expect(res.body.counters.companiesVerified).toBe(1);
    expect(res.body.sources).toHaveLength(1);
    expect(res.body.sources[0].sourceName).toBe("Tavily");
    expect(res.body.activity.some((e: { message: string }) => e.message.includes("Acme Robotics"))).toBe(true);
    // Never a fabricated progress percentage anywhere in the response.
    expect(JSON.stringify(res.body)).not.toMatch(/"percent"|"progressPercent"/i);
  });

  it("reports stale when the run is still 'running' but its heartbeat has gone quiet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ ...RUN_ROW, last_heartbeat_at: "2020-01-01T00:00:00.000Z" }] },
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/runs/${RUN_1}/progress`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.stale).toBe(true);
  });

  it("is never stale for a completed run even with an old heartbeat", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ ...RUN_ROW, status: "completed", completed_at: "2026-01-05T06:10:00.000Z", last_heartbeat_at: "2020-01-01T00:00:00.000Z" }] },
      { rowCount: 0, rows: [] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/runs/${RUN_1}/progress`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.stale).toBe(false);
    expect(res.body.run.status).toBe("completed");
  });
});
