import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const generateIcpCandidatesMock = vi.fn();
vi.mock("../src/lib/icpGenerator.js", () => ({
  generateIcpCandidates: (...args: unknown[]) => generateIcpCandidatesMock(...args),
  MIN_ICP_QUANTITY: 1,
  MAX_ICP_QUANTITY: 5,
}));

const { icpProfilesRouter } = await import("../src/routes/icpProfiles.js");
const { errorHandler } = await import("../src/middleware/errorHandler.js");

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/icp-profiles", icpProfilesRouter);
  app.use(errorHandler);
  return app;
}

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const ICP_1 = "77777777-7777-7777-7777-777777777777";
const USER_1 = "user-1";

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  generateIcpCandidatesMock.mockReset();
});

function mockMembership(role = "owner") {
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}

function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

const VALID_CANDIDATE = {
  name: "Mid-Market SaaS Engineering Teams",
  segment: "Mid-market SaaS",
  description: "Engineering-led SaaS companies scaling their infrastructure.",
  industry: "SaaS",
  geography: "India",
  companySize: "50-500 employees",
  businessModel: "B2B SaaS",
  productsServices: "CI/CD platform",
  painPoints: ["Slow deployments"],
  decisionMakerTitles: ["CTO"],
  buyingSignals: ["Hiring platform engineers"],
  exclusions: [],
  rationale: "Matches the business's stated infra focus.",
};

describe("POST /icp-profiles/generate", () => {
  it("honestly reports not_configured without inserting any rows", async () => {
    const app = buildApp();
    generateIcpCandidatesMock.mockResolvedValue({
      status: "not_configured",
      candidates: null,
      providerName: null,
      message: "No LLM provider is configured.",
      requestedQuantity: 3,
      actualQuantity: 0,
      modelUsed: null,
      usage: null,
      contextSummary: "",
    });
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]); // project exists

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 3 });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("not_configured");
    expect(res.body.icpProfiles).toEqual([]);
    const insertCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO icp_profiles"));
    expect(insertCall).toBeUndefined();
  });

  it("persists each returned candidate as a draft row with generation_method='ai_generated' and an audit event", async () => {
    const app = buildApp();
    generateIcpCandidatesMock.mockResolvedValue({
      status: "ok",
      candidates: [VALID_CANDIDATE],
      providerName: "anthropic",
      message: null,
      requestedQuantity: 1,
      actualQuantity: 1,
      modelUsed: "claude-sonnet",
      usage: { inputTokens: 100, outputTokens: 50 },
      contextSummary: "Business name: Acme Cloud",
    });
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // SELECT name FROM icp_profiles (taken names)
      { rowCount: 0, rows: [] }, // loadOverlapProfiles: existing non-archived profiles for overlap-warning check
      { rowCount: 1, rows: [{ id: ICP_1, name: VALID_CANDIDATE.name, status: "draft", generation_method: "ai_generated" }] }, // INSERT icp_profiles
      undefined, // INSERT audit_events
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 1 });

    expect(res.status).toBe(201);
    expect(res.body.icpProfiles).toHaveLength(1);
    expect(res.body.icpProfiles[0].status).toBe("draft");

    const insertCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO icp_profiles"));
    expect(insertCall).toBeDefined();
    expect(insertCall?.[0]).toContain("'ai_generated'");

    const auditCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO audit_events") && sql.includes("icp_profile.ai_generated"),
    );
    expect(auditCall).toBeDefined();
  });

  it("disambiguates a candidate name that collides with an existing ICP's name", async () => {
    const app = buildApp();
    generateIcpCandidatesMock.mockResolvedValue({
      status: "ok",
      candidates: [VALID_CANDIDATE],
      providerName: "anthropic",
      message: null,
      requestedQuantity: 1,
      actualQuantity: 1,
      modelUsed: "claude-sonnet",
      usage: { inputTokens: 100, outputTokens: 50 },
      contextSummary: "",
    });
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ name: VALID_CANDIDATE.name }] }, // taken names already includes this exact name
      { rowCount: 0, rows: [] }, // loadOverlapProfiles
      { rowCount: 1, rows: [{ id: ICP_1, name: `${VALID_CANDIDATE.name} (2)` }] },
      undefined,
    ]);

    await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 1 });

    const insertCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO icp_profiles"));
    expect((insertCall?.[1] as unknown[])[2]).toBe(`${VALID_CANDIDATE.name} (2)`);
  });

  it("flags a newly-generated candidate that overlaps a pre-existing ICP in overlapWarnings, without blocking creation", async () => {
    const app = buildApp();
    generateIcpCandidatesMock.mockResolvedValue({
      status: "ok",
      candidates: [VALID_CANDIDATE],
      providerName: "anthropic",
      message: null,
      requestedQuantity: 1,
      actualQuantity: 1,
      modelUsed: "claude-sonnet",
      usage: { inputTokens: 100, outputTokens: 50 },
      contextSummary: "",
    });
    const existingSimilarProfile = {
      id: "existing-1",
      name: VALID_CANDIDATE.name,
      segment: VALID_CANDIDATE.segment,
      description: VALID_CANDIDATE.description,
      firmographics: { industry: VALID_CANDIDATE.industry, geography: VALID_CANDIDATE.geography, companySize: VALID_CANDIDATE.companySize },
      decision_maker_titles: VALID_CANDIDATE.decisionMakerTitles,
      pain_points: VALID_CANDIDATE.painPoints,
      buying_signals: VALID_CANDIDATE.buyingSignals,
    };
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // taken names
      { rowCount: 1, rows: [existingSimilarProfile] }, // loadOverlapProfiles
      { rowCount: 1, rows: [{ id: ICP_1, name: VALID_CANDIDATE.name, firmographics: existingSimilarProfile.firmographics, segment: VALID_CANDIDATE.segment, description: VALID_CANDIDATE.description, decision_maker_titles: VALID_CANDIDATE.decisionMakerTitles, pain_points: VALID_CANDIDATE.painPoints, buying_signals: VALID_CANDIDATE.buyingSignals }] }, // INSERT icp_profiles
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 1 });

    expect(res.status).toBe(201);
    // Creation still happened — overlap is a warning, never a block.
    expect(res.body.icpProfiles).toHaveLength(1);
    expect(res.body.overlapWarnings[ICP_1]).toBeDefined();
    expect(res.body.overlapWarnings[ICP_1][0].classification).toBe("duplicate");
    expect(res.body.overlapWarnings[ICP_1][0].otherProfileId).toBe("existing-1");
  });
});

describe("POST /icp-profiles/check-overlap", () => {
  it("is a pure dry-run — never writes to the database", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // loadOverlapProfiles — no existing profiles
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/check-overlap`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Career Switchers", description: "People changing careers into tech." });

    expect(res.status).toBe(200);
    expect(res.body.overlaps).toEqual([]);
    expect(res.body.highestClassification).toBe("distinct");
    const writeCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && /INSERT|UPDATE|DELETE/i.test(sql));
    expect(writeCall).toBeUndefined();
  });

  it("ranks overlapping existing profiles and excludes the candidate's own id (edit-in-progress case)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      {
        rowCount: 2,
        rows: [
          { id: ICP_1, name: "Career Switchers", description: "People switching careers into tech." }, // itself — must be excluded
          {
            id: "other-1",
            name: "Career Changers",
            description: "People switching careers into technology roles.",
            firmographics: {},
          },
        ],
      },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/check-overlap`)
      .set("X-Dev-User-Id", USER_1)
      .send({ id: ICP_1, name: "Career Switchers", description: "People switching careers into tech." });

    expect(res.status).toBe(200);
    expect(res.body.overlaps).toHaveLength(1);
    expect(res.body.overlaps[0].otherProfileId).toBe("other-1");
  });
});

describe("POST /icp-profiles/:id/regenerate", () => {
  it("refuses to regenerate a manually-created profile", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1, generation_method: "manual", status: "draft" }] }, // loadIcpProfileOr404
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/regenerate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(400);
    expect(generateIcpCandidatesMock).not.toHaveBeenCalled();
  });

  it("refuses to regenerate an already-approved profile", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: ICP_1, generation_method: "ai_generated", status: "approved" }] },
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/regenerate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(409);
    expect(generateIcpCandidatesMock).not.toHaveBeenCalled();
  });

  it("replaces the existing row's content in place and writes an audit event", async () => {
    const app = buildApp();
    generateIcpCandidatesMock.mockResolvedValue({
      status: "ok",
      candidates: [VALID_CANDIDATE],
      providerName: "anthropic",
      message: null,
      requestedQuantity: 1,
      actualQuantity: 1,
      modelUsed: "claude-sonnet",
      usage: { inputTokens: 80, outputTokens: 40 },
      contextSummary: "",
    });
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: ICP_1, generation_method: "ai_generated", status: "draft" }] }, // loadIcpProfileOr404
      { rowCount: 0, rows: [] }, // taken names (excluding self)
      { rowCount: 1, rows: [{ id: ICP_1, name: VALID_CANDIDATE.name, status: "draft" }] }, // UPDATE
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/regenerate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.icpProfile.id).toBe(ICP_1);
    expect(generateIcpCandidatesMock).toHaveBeenCalledWith(expect.anything(), TENANT_A, PROJECT_1, 1);

    const auditCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO audit_events") && sql.includes("icp_profile.regenerated"),
    );
    expect(auditCall).toBeDefined();
  });
});

describe("POST /icp-profiles — Core Hardening Sprint Priority 2: is_primary exclusivity", () => {
  it("unsets any existing primary ICP in this project before inserting a new isPrimary:true one", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [] }, // UPDATE icp_profiles SET is_primary = false ...
      { rowCount: 1, rows: [{ id: ICP_1, name: "New Primary", is_primary: true }] }, // INSERT
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "New Primary", isPrimary: true });

    expect(res.status).toBe(201);
    const unsetCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("SET is_primary = false"),
    );
    expect(unsetCall).toBeDefined();
    expect(unsetCall![1]).toEqual([PROJECT_1, TENANT_A]);

    // The unset must run BEFORE the insert, not after.
    const insertCallIndex = queryMock.mock.calls.findIndex(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO icp_profiles"));
    const unsetCallIndex = queryMock.mock.calls.findIndex(([sql]) => typeof sql === "string" && sql.includes("SET is_primary = false"));
    expect(unsetCallIndex).toBeLessThan(insertCallIndex);
  });

  it("does NOT touch is_primary on other rows when creating a non-primary ICP", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1, name: "Draft", is_primary: false }] }, // INSERT
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles`)
      .set("X-Dev-User-Id", USER_1)
      .send({ name: "Draft" });

    expect(res.status).toBe(201);
    expect(queryMock).not.toHaveBeenCalledWith(expect.stringContaining("SET is_primary = false"), expect.anything());
  });
});

describe("POST /icp-profiles/:id/archive", () => {
  it("writes an 'icp_profile.archived' audit event (confirmed-missing gap, now fixed)", async () => {
    const app = buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: ICP_1, status: "draft" }] }, // loadIcpProfileOr404
      { rowCount: 1, rows: [{ id: ICP_1, status: "archived" }] }, // UPDATE
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/icp-profiles/${ICP_1}/archive`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    const auditCall = queryMock.mock.calls.find(
      ([sql]) => typeof sql === "string" && sql.includes("INSERT INTO audit_events") && sql.includes("icp_profile.archived"),
    );
    expect(auditCall).toBeDefined();
  });
});
