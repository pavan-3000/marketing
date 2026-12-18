import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * Route-level tests for POST .../campaigns/generate — complements
 * test/campaignGenerator.test.ts (which covers generateCampaignProposals()
 * in isolation) and test/campaigns.test.ts (which covers the rest of the
 * campaigns router against a fully mocked pg pool). This file mocks
 * ../src/lib/campaignIntelligence.js and ../src/lib/campaignGenerator.js
 * directly (same vi.doMock + dynamic re-import convention as
 * campaignGenerator.test.ts) so it can assert exactly what the ROUTE does
 * with the quantity it's given and with a repeated idempotency key, without
 * needing to replay gatherCampaignIntelligence's real multi-query sequence.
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

function fakeProposal(name: string) {
  return {
    campaignName: name,
    campaignType: "lead_generation",
    primaryObjective: "Generate demo requests",
    targetIcp: null,
    targetAudience: "Small business owners",
    customerProblem: "Manual process takes too long",
    proposedSolution: "Automation",
    valueProposition: "Save time",
    competitiveDifferentiation: null,
    competitorEvidence: [],
    recommendedChannels: ["email"],
    messagingAngle: "Time saved",
    contentIdeas: [],
    cta: "Book a demo",
    landingPageRecommendation: null,
    leadMagnetRecommendation: null,
    recommendedTimeline: null,
    suggestedBudget: null,
    successMetrics: ["demo requests"],
    risksAndAssumptions: [],
    whyRecommended: "Honest reasoning",
    dataSourcesUsed: [],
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
  const { campaignsRouter } = await import("../src/routes/campaigns.js");
  const { errorHandler } = await import("../src/middleware/errorHandler.js");
  const app = express();
  app.use(express.json());
  app.use("/api/v1/tenants/:tenantId/projects/:projectId/campaigns", campaignsRouter);
  app.use(errorHandler);
  return app;
}

describe("POST .../campaigns/generate — quantity + idempotency", () => {
  it("forwards the requested quantity to generateCampaignProposals and inserts exactly that many rows — never 4 generated and sliced down", async () => {
    const generateMock = vi.fn(async (_db: unknown, _tenantId: string, _projectId: string, _intel: unknown, quantity: number) => ({
      status: "ok",
      proposals: Array.from({ length: quantity }, (_, i) => fakeProposal(`Campaign ${i + 1}`)),
      providerName: "openai",
      message: null,
      requestedQuantity: quantity,
      actualQuantity: quantity,
      modelUsed: "gpt-5.4-nano",
      usage: { inputTokens: 100, outputTokens: 200 },
    }));
    vi.doMock("../src/lib/campaignGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/campaignGenerator.js")>("../src/lib/campaignGenerator.js");
      return { ...actual, generateCampaignProposals: generateMock };
    });

    const app = await buildApp();

    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      // no idempotency check (no key sent); fakeProposal's targetIcp is
      // null, so the route never issues an icp_profiles lookup query.
      { rowCount: 1, rows: [{ id: "c1" }] }, // insert campaign 1
      undefined, // audit event 1
      { rowCount: 1, rows: [{ id: "c2" }] }, // insert campaign 2
      undefined, // audit event 2
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/campaigns/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 2 });

    expect(res.status).toBe(201);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(generateMock.mock.calls[0][4]).toBe(2); // quantity param forwarded
    expect(res.body.campaigns).toHaveLength(2);
    expect(res.body.requestedQuantity).toBe(2);
    expect(res.body.actualQuantity).toBe(2);
  });

  it("defaults quantity to 1 when the request body omits it", async () => {
    const generateMock = vi.fn(async (_db: unknown, _tenantId: string, _projectId: string, _intel: unknown, quantity: number) => ({
      status: "ok",
      proposals: [fakeProposal("Solo campaign")],
      providerName: "openai",
      message: null,
      requestedQuantity: quantity,
      actualQuantity: 1,
      modelUsed: "gpt-5.4-nano",
      usage: { inputTokens: 50, outputTokens: 80 },
    }));
    vi.doMock("../src/lib/campaignGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/campaignGenerator.js")>("../src/lib/campaignGenerator.js");
      return { ...actual, generateCampaignProposals: generateMock };
    });

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: "c1" }] },
      undefined,
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/campaigns/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(201);
    expect(generateMock.mock.calls[0][4]).toBe(1);
  });

  it("returns the campaigns already created by a prior call with the same idempotencyKey, without generating again", async () => {
    const generateMock = vi.fn();
    vi.doMock("../src/lib/campaignGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/campaignGenerator.js")>("../src/lib/campaignGenerator.js");
      return { ...actual, generateCampaignProposals: generateMock };
    });

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      {
        rowCount: 1,
        rows: [{ id: "existing-1", generation_meta: { providerName: "openai", modelUsed: "gpt-5.4-nano", idempotencyKey: "key-123" } }],
      }, // idempotency lookup hit
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/campaigns/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 3, idempotencyKey: "key-123" });

    expect(res.status).toBe(200);
    expect(res.body.campaigns).toHaveLength(1);
    expect(res.body.campaigns[0].id).toBe("existing-1");
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("rejects a quantity outside 1-3", async () => {
    vi.doMock("../src/lib/campaignGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/campaignGenerator.js")>("../src/lib/campaignGenerator.js");
      return actual;
    });
    const app = await buildApp();
    queueResponses([...mockMembership()]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/campaigns/generate`)
      .set("X-Dev-User-Id", USER_1)
      .send({ quantity: 7 });

    expect(res.status).toBe(400);
  });
});
