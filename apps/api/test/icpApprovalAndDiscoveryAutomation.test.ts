import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as discovery.test.ts: fake the pg pool so these are
// true unit tests with no real Postgres.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const { icpProfilesRouter } = await import("../src/routes/icpProfiles.js");
const { discoveryAutomationRouter } = await import("../src/routes/discoveryAutomation.js");
const { qualifiedLeadsRouter } = await import("../src/routes/qualifiedLeads.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/icp-profiles", icpProfilesRouter);
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/discovery-automation", discoveryAutomationRouter);
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/qualified-leads", qualifiedLeadsRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "99999999-9999-9999-9999-999999999999";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const ICP_1 = "44444444-4444-4444-4444-444444444444";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
});

function mockMembership(role = "owner") {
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

describe("ICP approval lifecycle", () => {
  it("POST /icp-profiles/:id/approve transitions a draft ICP to approved with approved_by/approved_at set", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1, status: "draft" }] }, // loadIcpProfileOr404
      { rowCount: 0, rows: [] }, // UPDATE ... demote any other approved row to draft
      { rowCount: 0, rows: [] }, // UPDATE ... demote any other is_primary row
      { rowCount: 1, rows: [{ id: ICP_1, status: "approved", approved_by: USER_1 }] }, // UPDATE ... approve
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/approve`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.icpProfile.status).toBe("approved");
  });

  it("refuses to approve an archived ICP profile directly (409)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: ICP_1, status: "archived" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/approve`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(409);
  });

  it("denies approving an ICP profile with no active tenant membership (tenant isolation)", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/approve`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });
});

describe("Discovery automation gating on ICP approval status", () => {
  it("rejects enabling weekly discovery automation when the selected ICP is still 'draft' (400)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ status: "draft" }] }, // icp lookup
    ]);

    const res = await request(app)
      .put(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation`)
      .set("X-Dev-User-Id", USER_1)
      .send({ enabled: true, icpProfileId: ICP_1 });

    expect(res.status).toBe(400);
    expect(res.body.error ?? res.text).toBeTruthy();
  });

  it("allows enabling weekly discovery automation once the ICP is 'approved'", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ status: "approved" }] },
      { rowCount: 1, rows: [{ project_id: PROJECT_1, enabled: true, icp_profile_id: ICP_1 }] }, // upsert
    ]);

    const res = await request(app)
      .put(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation`)
      .set("X-Dev-User-Id", USER_1)
      .send({ enabled: true, icpProfileId: ICP_1 });

    expect(res.status).toBe(200);
    expect(res.body.settings.enabled).toBe(true);
  });

  it("allows disabling automation without requiring any ICP at all", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ project_id: PROJECT_1, enabled: false, icp_profile_id: null }] }, // upsert
    ]);

    const res = await request(app)
      .put(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation`)
      .set("X-Dev-User-Id", USER_1)
      .send({ enabled: false, icpProfileId: null });

    expect(res.status).toBe(200);
    expect(res.body.settings.enabled).toBe(false);
  });
});

describe("Core Hardening Sprint Priority 2 — deterministic ICP selection", () => {
  it("GET / (readiness) selects the approved-ICP list ordered by is_primary DESC first, not just oldest-approved", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // discovery_automation_settings: none configured
      { rowCount: 1, rows: [{ id: ICP_1, name: "Primary ICP" }] }, // approvedIcps (loadDiscoveryReadiness)
      { rowCount: 1, rows: [{ n: 0 }] }, // sourceCount
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const icpQueryCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("FROM icp_profiles") && sql.includes("status = 'approved'"),
    );
    expect(icpQueryCall).toBeDefined();
    expect(String(icpQueryCall![0])).toMatch(/ORDER BY is_primary DESC, approved_at ASC NULLS LAST, created_at ASC/);
  });
});

describe("Qualified leads route tenant isolation", () => {
  it("denies listing qualified leads with no active membership in the requested tenant", async () => {
    const app = buildApp();
    queueResponses([undefined, undefined, { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_1}/qualified-leads`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(403);
  });

  it("scopes the qualified-leads list query by this request's own tenant_id/project_id, never a caller-supplied one", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 0, rows: [] }, // SELECT qualified_leads
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/qualified-leads`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    const listCall = queryMock.mock.calls.find((call) => String(call[0]).includes("FROM qualified_leads"));
    expect(listCall).toBeDefined();
    expect(listCall![1]).toEqual([TENANT_A, PROJECT_1]);
  });
});
