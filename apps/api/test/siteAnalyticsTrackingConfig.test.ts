import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { siteAnalyticsRouter } = await import("../src/routes/siteAnalytics.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/site-analytics", siteAnalyticsRouter);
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
});

function mockMembership(role = "analyst") {
  return [
    undefined, // BEGIN
    undefined, // set_config
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }, // membership
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) {
    queryMock.mockResolvedValueOnce(r);
  }
}

describe("GET /site-analytics/tracking-config", () => {
  it("returns the honest default config (configured: false) when the project has no row yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // no website_tracking_configs row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/tracking-config`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.trackingConfig).toEqual({ trackingEnabled: true, respectDnt: true, configured: false });
  });

  it("returns the project's real configured values when a row exists", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ tracking_enabled: false, respect_dnt: false }] },
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/tracking-config`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.trackingConfig).toEqual({ trackingEnabled: false, respectDnt: false, configured: true });
  });

  it("404s when the project doesn't belong to the tenant", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/tracking-config`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});

describe("PATCH /site-analytics/tracking-config", () => {
  it("rejects a non-admin role with 403", async () => {
    const app = buildApp();
    queueResponses([...mockMembership("analyst"), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/tracking-config`)
      .set("X-Dev-User-Id", USER_1)
      .send({ trackingEnabled: false });

    expect(res.status).toBe(403);
  });

  it("upserts tracking_enabled=false for an admin, leaving respect_dnt untouched when omitted", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership("admin"),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ tracking_enabled: false, respect_dnt: true }] }, // upsert RETURNING
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/tracking-config`)
      .set("X-Dev-User-Id", USER_1)
      .send({ trackingEnabled: false });

    expect(res.status).toBe(200);
    expect(res.body.trackingConfig).toEqual({ trackingEnabled: false, respectDnt: true, configured: true });

    const upsertCall = queryMock.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].includes("INSERT INTO website_tracking_configs"),
    );
    expect(upsertCall).toBeDefined();
    // [tenantId, projectId, trackingEnabled, respectDnt, hasTrackingEnabled, hasRespectDnt]
    expect(upsertCall![1][4]).toBe(true); // trackingEnabled was present in the body
    expect(upsertCall![1][5]).toBe(false); // respectDnt was NOT present in the body
  });
});
