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
}));

const getLlmProviderMock = vi.fn();
vi.mock("../src/lib/llmProvider.js", () => ({
  getLlmProvider: () => getLlmProviderMock(),
}));

const isLlmBudgetExceededMock = vi.fn();
const recordLlmUsageMock = vi.fn();
vi.mock("../src/lib/llmBudget.js", () => ({
  isLlmBudgetExceeded: (...args: unknown[]) => isLlmBudgetExceededMock(...args),
  recordLlmUsage: (...args: unknown[]) => recordLlmUsageMock(...args),
}));

const setupRecommendedDiscoverySourcesMock = vi.fn();
vi.mock("../src/routes/discovery.js", () => ({
  setupRecommendedDiscoverySources: (...args: unknown[]) => setupRecommendedDiscoverySourcesMock(...args),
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
const ICP_1 = "44444444-4444-4444-4444-444444444444";
const STRATEGY_1 = "55555555-5555-5555-5555-555555555555";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  getLlmProviderMock.mockReset();
  isLlmBudgetExceededMock.mockReset().mockResolvedValue(false);
  recordLlmUsageMock.mockReset().mockResolvedValue(undefined);
  setupRecommendedDiscoverySourcesMock.mockReset();
});

function mockMembership(role = "owner") {
  return [
    undefined, // BEGIN
    undefined, // set_config
    { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }, // membership
  ];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

const ICP_FULL_ROW = {
  id: ICP_1,
  name: "Engineering College Placement Officers",
  status: "approved",
  segment: "Higher education",
  description: "Engineering colleges with active placement cells.",
  firmographics: { industries: ["college"], geographies: ["Bengaluru"] },
  decision_maker_titles: ["Training and Placement Officer"],
  pain_points: [],
  buying_signals: [],
  exclusions: [],
};

const PROFILE_ROW = {
  rowCount: 1,
  rows: [
    {
      company_name: "Acme Cloud",
      website_url: "https://acme.example",
      industry: "SaaS",
      value_proposition: null,
      target_markets: [],
      metadata: {},
    },
  ],
};
const EMPTY = { rowCount: 0, rows: [] };

describe("GET /discovery-automation/strategy", () => {
  it("returns strategy: null and the auto-resolved approved ICP when none has been generated yet", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1 }] }, // approved icp lookup
      EMPTY, // discovery_strategies select
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.strategy).toBeNull();
    expect(res.body.icpProfileId).toBe(ICP_1);
  });

  it("returns strategy: null with icpProfileId: null when no ICP is approved at all", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      EMPTY, // no approved icp
    ]);

    const res = await request(app)
      .get(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.strategy).toBeNull();
    expect(res.body.icpProfileId).toBeNull();
  });
});

describe("POST /discovery-automation/strategy/generate", () => {
  it("rejects when no ICP is approved (honest readiness message)", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }, EMPTY]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.error?.message ?? res.text).toContain("Approve an ICP");
  });

  it("persists a deterministic-fallback strategy when no LLM is configured, grounded in the ICP's own saved fields", async () => {
    getLlmProviderMock.mockReturnValue({ name: null, isConfigured: false, complete: vi.fn() });
    const app = buildApp();
    const savedRow = {
      id: STRATEGY_1,
      icp_profile_id: ICP_1,
      status: "draft",
      source: "deterministic_fallback",
      target_company_types: ["college"],
      industry: "college",
      sub_industry: null,
      geography: "Bengaluru",
      company_characteristics: [],
      company_size: null,
      decision_maker_titles: ["Training and Placement Officer"],
      search_keywords: ["Engineering College Placement Officers in Bengaluru"],
      recommended_sources: [],
      exclusions: [],
      icp_fit_criteria: "Engineering colleges with active placement cells.",
      rationale: "deterministic",
      context_summary: "summary",
      customer_edited: false,
      generated_at: new Date().toISOString(),
      accepted_at: null,
      accepted_by: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1 }] }, // approved icp lookup
      { rowCount: 1, rows: [ICP_FULL_ROW] }, // full icp row
      EMPTY, // existing discovery_strategies row
      PROFILE_ROW, // gatherIcpGenerationContext: project_profiles
      EMPTY, // growth_analyses
      EMPTY, // existing icp names
      EMPTY, // competitors
      { rowCount: 1, rows: [savedRow] }, // upsert INSERT ... RETURNING *
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.regenerated).toBe(true);
    expect(res.body.status).toBe("not_configured");
    expect(res.body.strategy.source).toBe("deterministic_fallback");
    expect(res.body.strategy.geography).toBe("Bengaluru");

    const insertCall = queryMock.mock.calls.find((call) => String(call[0]).includes("INSERT INTO discovery_strategies"));
    expect(insertCall).toBeDefined();
  });

  it("does not overwrite a customer-edited strategy unless force is passed", async () => {
    getLlmProviderMock.mockReturnValue({ name: null, isConfigured: false, complete: vi.fn() });
    const app = buildApp();
    const editedRow = {
      id: STRATEGY_1,
      icp_profile_id: ICP_1,
      status: "draft",
      source: "ai_generated",
      target_company_types: ["Custom edited type"],
      industry: null,
      sub_industry: null,
      geography: null,
      company_characteristics: [],
      company_size: null,
      decision_maker_titles: [],
      search_keywords: [],
      recommended_sources: [],
      exclusions: [],
      icp_fit_criteria: null,
      rationale: "original",
      context_summary: "summary",
      customer_edited: true,
      generated_at: new Date().toISOString(),
      accepted_at: null,
      accepted_by: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: ICP_1 }] },
      { rowCount: 1, rows: [ICP_FULL_ROW] },
      { rowCount: 1, rows: [editedRow] }, // existing strategy IS customer-edited
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.regenerated).toBe(false);
    expect(res.body.strategy.targetCompanyTypes).toEqual(["Custom edited type"]);
    const insertCall = queryMock.mock.calls.find((call) => String(call[0]).includes("INSERT INTO discovery_strategies"));
    expect(insertCall).toBeUndefined();
  });
});

describe("PATCH /discovery-automation/strategy/:id", () => {
  it("marks customer_edited true and updates only the provided fields", async () => {
    const app = buildApp();
    const updatedRow = {
      id: STRATEGY_1,
      icp_profile_id: ICP_1,
      status: "draft",
      source: "ai_generated",
      target_company_types: ["Engineering colleges"],
      industry: "college",
      sub_industry: null,
      geography: "Mumbai",
      company_characteristics: [],
      company_size: null,
      decision_maker_titles: [],
      search_keywords: [],
      recommended_sources: [],
      exclusions: [],
      icp_fit_criteria: null,
      rationale: "x",
      context_summary: "x",
      customer_edited: true,
      generated_at: new Date().toISOString(),
      accepted_at: null,
      accepted_by: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: STRATEGY_1 }] }, // existence check
      { rowCount: 1, rows: [updatedRow] }, // UPDATE ... RETURNING *
    ]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/${STRATEGY_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ geography: "Mumbai" });

    expect(res.status).toBe(200);
    expect(res.body.strategy.customerEdited).toBe(true);
    expect(res.body.strategy.geography).toBe("Mumbai");
  });

  it("404s when the strategy doesn't belong to this project", async () => {
    const app = buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }, EMPTY]);

    const res = await request(app)
      .patch(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/${STRATEGY_1}`)
      .set("X-Dev-User-Id", USER_1)
      .send({ geography: "Mumbai" });

    expect(res.status).toBe(404);
  });
});

describe("POST /discovery-automation/strategy/:id/accept", () => {
  it("creates real discovery sources via the shared setup-recommended logic and marks the strategy accepted", async () => {
    const app = buildApp();
    setupRecommendedDiscoverySourcesMock.mockResolvedValue({
      icpProfileId: ICP_1,
      icpName: "Engineering College Placement Officers",
      outcomes: [{ category: "public_directory", name: "OSM", status: "created", discoverySourceId: "src-1" }],
    });
    const acceptedRow = {
      id: STRATEGY_1,
      icp_profile_id: ICP_1,
      status: "accepted",
      source: "ai_generated",
      target_company_types: [],
      industry: null,
      sub_industry: null,
      geography: null,
      company_characteristics: [],
      company_size: null,
      decision_maker_titles: [],
      search_keywords: [],
      recommended_sources: [],
      exclusions: [],
      icp_fit_criteria: null,
      rationale: "x",
      context_summary: "x",
      customer_edited: false,
      generated_at: new Date().toISOString(),
      accepted_at: new Date().toISOString(),
      accepted_by: USER_1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: STRATEGY_1, icp_profile_id: ICP_1 }] }, // existing strategy lookup
      { rowCount: 1, rows: [acceptedRow] }, // UPDATE ... status='accepted'
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/discovery-automation/strategy/${STRATEGY_1}/accept`)
      .set("X-Dev-User-Id", USER_1);

    expect(res.status).toBe(200);
    expect(res.body.strategy.status).toBe("accepted");
    expect(res.body.sourceSetup.outcomes).toHaveLength(1);
    expect(setupRecommendedDiscoverySourcesMock).toHaveBeenCalledWith(
      expect.anything(),
      TENANT_A,
      USER_1,
      PROJECT_1,
      ICP_1,
    );
  });
});
