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

describe("GET /api/v1/tenants/:tenantId/projects/:projectId/site-analytics/installation-status", () => {
  it("reports verified=true with a real recent event's timestamp and domain", async () => {
    const app = buildApp();
    const recentTimestamp = new Date().toISOString();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ started_at: recentTimestamp, landing_url: "https://www.customer-site.example/pricing" }],
      }, // lastSession
      { rowCount: 1, rows: [{ count: 5 }] }, // recentNonBot
      { rowCount: 1, rows: [{ count: 120 }] }, // totalSessionsEver
      { rowCount: 1, rows: [{ allowed_origins: ["https://www.customer-site.example"] }] }, // allowedOrigins
      { rowCount: 0, rows: [] }, // trackingVerified — no project_profiles row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const status = res.body.installationStatus;
    expect(status.verified).toBe(true);
    expect(status.lastEventAt).toBe(recentTimestamp);
    expect(status.lastEventDomain).toBe("www.customer-site.example");
    expect(status.domainMismatch).toBe(false);
    expect(status.totalSessionsEver).toBe(120);
    expect(status.trackingSetupVerifiedAt).toBeNull();
  });

  it("reports verified=false (honest, never a false positive) when there is no recent event, even with old history", async () => {
    const app = buildApp();
    const oldTimestamp = new Date(Date.now() - 1000 * 60 * 60 * 24 * 10).toISOString(); // 10 days ago

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ started_at: oldTimestamp, landing_url: "https://www.customer-site.example/" }] }, // lastSession
      { rowCount: 1, rows: [{ count: 0 }] }, // recentNonBot — zero in the last 24h
      { rowCount: 1, rows: [{ count: 80 }] }, // totalSessionsEver — history exists, just not recent
      { rowCount: 1, rows: [{ allowed_origins: ["https://www.customer-site.example"] }] }, // allowedOrigins
      { rowCount: 0, rows: [] }, // trackingVerified — no project_profiles row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const status = res.body.installationStatus;
    expect(status.verified).toBe(false);
    expect(status.lastEventAt).toBe(oldTimestamp);
    expect(status.totalSessionsEver).toBe(80);
  });

  it("reports verified=true with no events ever (honest zero state, never fabricated)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // lastSession — never arrived
      { rowCount: 1, rows: [{ count: 0 }] }, // recentNonBot
      { rowCount: 1, rows: [{ count: 0 }] }, // totalSessionsEver
      { rowCount: 1, rows: [{ allowed_origins: [] }] }, // allowedOrigins
      { rowCount: 0, rows: [] }, // trackingVerified — no project_profiles row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const status = res.body.installationStatus;
    expect(status.verified).toBe(false);
    expect(status.lastEventAt).toBeNull();
    expect(status.lastEventDomain).toBeNull();
    expect(status.domainMismatch).toBe(false);
    expect(status.trackingSetupVerifiedAt).toBeNull();
  });

  it("flags domainMismatch when the most recent real event arrived from a host not in allowed_origins", async () => {
    const app = buildApp();
    const recentTimestamp = new Date().toISOString();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ started_at: recentTimestamp, landing_url: "https://staging.other-domain.example/page" }],
      }, // lastSession — unexpected domain
      { rowCount: 1, rows: [{ count: 2 }] }, // recentNonBot
      { rowCount: 1, rows: [{ count: 10 }] }, // totalSessionsEver
      { rowCount: 1, rows: [{ allowed_origins: ["https://www.customer-site.example"] }] }, // allowedOrigins — doesn't include staging.other-domain.example
      { rowCount: 0, rows: [] }, // trackingVerified — no project_profiles row
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const status = res.body.installationStatus;
    expect(status.verified).toBe(true);
    expect(status.lastEventDomain).toBe("staging.other-domain.example");
    expect(status.domainMismatch).toBe(true);
  });

  it("reports trackingSetupVerifiedAt from project_profiles once a real diagnostic event has been verified — independent of real visitor activity", async () => {
    const app = buildApp();
    const verifiedAt = "2026-11-29T08:00:00.000Z";
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // lastSession — never arrived
      { rowCount: 1, rows: [{ count: 0 }] }, // recentNonBot
      { rowCount: 1, rows: [{ count: 0 }] }, // totalSessionsEver — zero real visitors
      { rowCount: 1, rows: [{ allowed_origins: [] }] }, // allowedOrigins
      { rowCount: 1, rows: [{ tracking_verified_at: verifiedAt }] }, // trackingVerified — real diagnostic event verified
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const status = res.body.installationStatus;
    expect(status.verified).toBe(false);
    expect(status.totalSessionsEver).toBe(0);
    expect(status.trackingSetupVerifiedAt).toBe(verifiedAt);
  });

  it("404s when the project doesn't belong to the tenant", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 0, rows: [] }, // project does not exist
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/site-analytics/installation-status`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(404);
  });
});
