import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * Route-level tests for POST .../sequences/generate — complements
 * test/sequenceGenerator.test.ts (generateSequenceProposal() in isolation)
 * and test/sequences.test.ts (the rest of the sequences router). Mocks
 * ../src/lib/campaignIntelligence.js and ../src/lib/sequenceGenerator.js
 * directly (same vi.doMock + dynamic re-import convention as
 * test/campaignsGenerateRoute.test.ts) so it asserts exactly what the ROUTE
 * does with the generator's output, without replaying
 * gatherCampaignIntelligence's real multi-query sequence.
 */

const queryMock = vi.fn();
const releaseMock = vi.fn();
const connectMock = vi.fn(async () => ({ query: queryMock, release: releaseMock }));

vi.mock("../src/db/pool.js", () => ({
  pool: { connect: connectMock },
}));

const TENANT_A = "11111111-1111-1111-1111-111111111111";
const PROJECT_1 = "33333333-3333-3333-3333-333333333333";
const USER_1 = "user-1";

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

function fakeProposal() {
  return {
    name: "Switcher demo sequence",
    description: "A short, value-led sequence.",
    objective: "Book demos",
    steps: [
      { dayOffset: 0, stepType: "email", messageDraftVariantChannel: "email", purpose: "Introduction", taskInstructions: null },
      { dayOffset: 3, stepType: "call_task", messageDraftVariantChannel: null, purpose: "Follow-up call", taskInstructions: "Ask about pain points." },
    ],
    whyRecommended: "Honest reasoning",
    confidence: "low" as const,
  };
}

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  vi.resetModules();
  vi.doMock("../src/lib/campaignIntelligence.js", () => ({
    gatherCampaignIntelligence: vi.fn(async () => ({
      readiness: {
        businessProfileAvailable: false,
        websiteAnalysisAvailable: false,
        icpAvailable: false,
        competitorInfoAvailable: false,
        prospectDataAvailable: false,
        historicalCampaignDataAvailable: false,
      },
      profile: null,
      websiteAnalysis: null,
      icpProfiles: [],
      competitors: { trackedCount: 0, analyzedCount: 0, items: [] },
      keywordOpportunities: { hasOwnSiteData: false, hasCompetitorData: false, topTerms: [] },
      prospects: { totalLeads: 0, scoredLeads: 0, avgLeadScore: null, highScoringLeadCount: 0, discoveredOrganizationCount: 0 },
      historicalCampaigns: { totalCampaigns: 0, byStatus: {}, recent: [], totalRevenueWon: null, totalDealsWon: 0 },
    })),
  }));
});

async function buildApp() {
  const { sequencesRouter } = await import("../src/routes/sequences.js");
  const { errorHandler } = await import("../src/middleware/errorHandler.js");
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/sequences", sequencesRouter);
  app.use(errorHandler);
  return app;
}

describe("POST .../sequences/generate", () => {
  it("creates a real draft sequence + steps from the generator's proposal, tagged generation_source='ai'", async () => {
    const proposal = fakeProposal();
    const generateMock = vi.fn(async () => ({
      status: "ok",
      proposal,
      providerName: "openai",
      message: null,
      modelUsed: "gpt-5.4-nano",
      usage: { inputTokens: 100, outputTokens: 200 },
    }));
    vi.doMock("../src/lib/sequenceGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/sequenceGenerator.js")>("../src/lib/sequenceGenerator.js");
      return { ...actual, generateSequenceProposal: generateMock };
    });

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 1, rows: [{ id: "seq-1", name: proposal.name, status: "draft", generation_source: "ai" }] }, // INSERT sequences
      { rowCount: 1, rows: [] }, // DELETE sequence_steps (replaceSteps, no-op on create)
      { rowCount: 1, rows: [{ id: "s0" }] }, // INSERT step 0
      { rowCount: 1, rows: [{ id: "s1" }] }, // INSERT step 1
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ objective: "Book demos with cost-conscious switchers" });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe("ok");
    expect(res.body.sequence.generation_source).toBe("ai");
    expect(generateMock).toHaveBeenCalledTimes(1);

    const insertCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequences"));
    expect(insertCall![0]).toContain("'draft'");
    expect(insertCall![0]).toContain("'ai'");
  });

  it("returns the honest not_configured status without creating any sequence when no LLM provider is set up", async () => {
    vi.doMock("../src/lib/sequenceGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/sequenceGenerator.js")>("../src/lib/sequenceGenerator.js");
      return {
        ...actual,
        generateSequenceProposal: vi.fn(async () => ({
          status: "not_configured",
          proposal: null,
          providerName: null,
          message: "No LLM provider is configured.",
          modelUsed: null,
          usage: null,
        })),
      };
    });

    const app = await buildApp();
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]); // project exists only

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ objective: "Book demos" });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("not_configured");
    expect(res.body.sequence).toBeNull();
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequences"))).toBe(false);
  });

  it("rejects a targetIcpProfileId that doesn't belong to this project", async () => {
    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // icp lookup: not found
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ objective: "Book demos", targetIcpProfileId: "99999999-9999-9999-9999-999999999999" });

    expect(res.status).toBe(400);
  });
});
