import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

// Same mocking pattern as discovery.test.ts: fake pg so this is a true unit
// test with no real Postgres. resolveApolloApiKey and env.tavilyApiKey are
// mocked directly (rather than exercised through getIntegrationCredential's
// own DB query) so each test can toggle "Apollo/Tavily configured" without
// juggling extra queryMock slots unrelated to what's being tested.
const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));
vi.mock("../src/db/pool.js", () => ({ pool: { connect: connectMock } }));

const resolveApolloApiKeyMock = vi.fn();
vi.mock("../src/lib/providerCredentials.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/providerCredentials.js")>();
  return { ...actual, resolveApolloApiKey: (...args: unknown[]) => resolveApolloApiKeyMock(...args) };
});

vi.mock("../src/config/env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/env.js")>();
  return { ...actual, env: { ...actual.env, tavilyApiKey: null as string | null } };
});

const { discoverySourcesRouter } = await import("../src/routes/discovery.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");
const { env } = await import("../src/config/env.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/discovery-sources", discoverySourcesRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const TENANT_B = "22222222-2222-2222-2222-222222222222";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const ICP_1 = "44444444-4444-4444-4444-444444444444";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  resolveApolloApiKeyMock.mockReset();
  resolveApolloApiKeyMock.mockResolvedValue(null);
  (env as { tavilyApiKey: string | null }).tavilyApiKey = null;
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

function icpRow(overrides: Partial<{ name: string; status: string; firmographics: unknown }> = {}) {
  return {
    rowCount: 1,
    rows: [
      {
        id: ICP_1,
        name: overrides.name ?? "Engineering College Placement Officers",
        status: overrides.status ?? "approved",
        firmographics: overrides.firmographics ?? { industries: ["engineering college"], geographies: ["India"] },
      },
    ],
  };
}

/** enforceQuota's own real two-query shape (getTenantPlan then countCurrentUsage) — "enterprise" plan has an unlimited (null) discoverySources cap, so every create in a test always passes regardless of a mocked current count. */
function quotaPassResponses() {
  return [
    { rows: [{ plan: "enterprise" }] }, // getTenantPlan
    { rows: [{ count: 0 }] }, // countCurrentUsage
  ];
}

describe("POST /discovery-sources/setup-recommended", () => {
  it("requires an approved ICP — 400 when none exists", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), mockProjectExists(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/approve an icp/i);
  });

  it("auto-picks the earliest-approved ICP, creates the free public_directory source (real category match), and honestly reports Tavily/Apollo as unavailable when uncredentialed", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] }, // auto-pick approved ICP
      icpRow(),
      { rowCount: 0, rows: [] }, // alreadyAutoConfigured(public_directory) -> none
      ...quotaPassResponses(),
      { rows: [{ id: "src-pd" }] }, // INSERT public_directory
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.icpProfileId).toBe(ICP_1);
    const byCategory = Object.fromEntries(
      (res.body.outcomes as { category: string; status: string }[]).map((o) => [o.category, o]),
    );
    expect(byCategory.public_directory.status).toBe("created");
    expect(byCategory.public_directory.discoverySourceId).toBe("src-pd");
    expect(byCategory.tavily.status).toBe("unavailable");
    expect(byCategory.tavily.reason).toMatch(/tavily api key/i);
    expect(byCategory.apollo.status).toBe("unavailable");
    expect(byCategory.apollo.reason).toMatch(/apollo api key/i);
  });

  it("creates Tavily and Apollo sources, with real ICP-derived search queries, once both are genuinely credentialed", async () => {
    (env as { tavilyApiKey: string | null }).tavilyApiKey = "tvly-real-key";
    resolveApolloApiKeyMock.mockResolvedValue("real-apollo-key");

    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      icpRow(),
      { rowCount: 0, rows: [] }, // alreadyAutoConfigured(public_directory)
      ...quotaPassResponses(),
      { rows: [{ id: "src-pd" }] },
      { rowCount: 0, rows: [] }, // alreadyAutoConfigured(licensed_api, tavily)
      ...quotaPassResponses(),
      { rows: [{ id: "src-tavily" }] },
      { rowCount: 0, rows: [] }, // alreadyAutoConfigured(licensed_api, apollo)
      ...quotaPassResponses(),
      { rows: [{ id: "src-apollo" }] },
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const byCategory = Object.fromEntries(
      (res.body.outcomes as { category: string; status: string; discoverySourceId?: string }[]).map((o) => [o.category, o]),
    );
    expect(byCategory.tavily.status).toBe("created");
    expect(byCategory.tavily.discoverySourceId).toBe("src-tavily");
    expect(byCategory.apollo.status).toBe("created");
    expect(byCategory.apollo.discoverySourceId).toBe("src-apollo");

    // Real ICP-derived query, never a hardcoded/generic placeholder.
    const tavilyInsertCall = queryMock.mock.calls.find(
      ([sql, params]) =>
        typeof sql === "string" && sql.includes("INSERT INTO discovery_sources") && JSON.stringify(params).includes("tavily"),
    );
    expect(tavilyInsertCall).toBeDefined();
    const config = JSON.parse(tavilyInsertCall![1][4] as string);
    expect(config.query).toMatch(/Engineering College Placement Officers/);
    expect(config.query).toMatch(/India/);
    expect(config.autoRecommended).toBe(true);
    expect(config.icpProfileId).toBe(ICP_1);
  });

  it("is idempotent — re-running after sources already exist reports already_configured, never creating duplicates", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      icpRow(),
      { rowCount: 1, rows: [{ id: "existing-pd" }] }, // alreadyAutoConfigured(public_directory) -> found
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const directoryOutcome = res.body.outcomes.find((o: { category: string }) => o.category === "public_directory");
    expect(directoryOutcome.status).toBe("already_configured");
    expect(directoryOutcome.discoverySourceId).toBe("existing-pd");
    // No INSERT INTO discovery_sources should have happened for public_directory.
    const insertCalls = queryMock.mock.calls.filter(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO discovery_sources"),
    );
    expect(insertCalls).toHaveLength(0);
  });

  it("expands a composite singular-shape ICP geography into real cities and persists geographyAreas alongside geography (live bug fix: 'India (Bengaluru, Hyderabad, ... and nationwide remote)')", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      icpRow({
        firmographics: {
          industries: ["engineering college"],
          geography: "India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)",
        },
      }),
      { rowCount: 0, rows: [] }, // alreadyAutoConfigured(public_directory)
      ...quotaPassResponses(),
      { rows: [{ id: "src-pd" }] },
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const directoryOutcome = res.body.outcomes.find((o: { category: string }) => o.category === "public_directory");
    expect(directoryOutcome.status).toBe("created");

    const insertCall = queryMock.mock.calls.find(
      ([sql, params]: [string, unknown[]]) =>
        typeof sql === "string" && sql.includes("INSERT INTO discovery_sources") && JSON.stringify(params).includes("src-pd"),
    );
    // Fall back to locating by position if the id isn't echoed in params (insert happens before the id is known).
    const pdInsertCall =
      insertCall ??
      queryMock.mock.calls.find(
        ([sql, params]: [string, unknown[]]) =>
          typeof sql === "string" && sql.includes("INSERT INTO discovery_sources") && JSON.stringify(params).includes("public_directory"),
      );
    expect(pdInsertCall).toBeDefined();
    const config = JSON.parse(pdInsertCall![1][4] as string);
    expect(config.geographyAreas).toEqual(["Bengaluru", "Hyderabad", "Chennai", "Mumbai", "Pune", "Delhi NCR"]);
    expect(config.geography).toBe("India (Bengaluru, Hyderabad, Chennai, Mumbai, Pune, Delhi NCR, and nationwide remote)");
  });

  it("marks public_directory 'unavailable' with a clear, actionable reason (never silently creates a broken source) when the ICP has no resolvable geography", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      icpRow({ firmographics: { industries: ["engineering college"], geographies: [] } }),
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const directoryOutcome = res.body.outcomes.find((o: { category: string }) => o.category === "public_directory");
    expect(directoryOutcome.status).toBe("unavailable");
    expect(directoryOutcome.reason).toMatch(/no resolvable geography/i);
    const insertCalls = queryMock.mock.calls.filter(
      ([sql, params]: [string, unknown[]]) =>
        typeof sql === "string" && sql.includes("INSERT INTO discovery_sources") && JSON.stringify(params).includes("public_directory"),
    );
    expect(insertCalls).toHaveLength(0);
  });

  it("never recommends public_directory for an ICP whose industry doesn't map to any real supported OSM category", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      icpRow({ name: "Mobile Game Studios", firmographics: { industries: ["mobile gaming"], geographies: [] } }),
      undefined, // audit_events insert
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const directoryOutcome = res.body.outcomes.find((o: { category: string }) => o.category === "public_directory");
    expect(directoryOutcome.status).toBe("unavailable");
    expect(directoryOutcome.reason).toMatch(/doesn't map/i);
  });

  it("rejects an explicit icpProfileId that isn't approved yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      mockProjectExists(),
      icpRow({ status: "draft" }),
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({ icpProfileId: ICP_1 });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/approve it first/i);
  });

  it("404s when the project doesn't belong to the authenticated tenant (tenant isolation)", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 0, rows: [] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_B}/projects/${PROJECT_1}/discovery-sources/setup-recommended`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(404);
  });
});
