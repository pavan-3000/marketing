import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

/**
 * Route-level tests for POST .../sequences/generate-from-growth-journey —
 * the "Generate from my Growth Journey" one-click primary AI experience.
 * Same convention as sequencesGenerateRoute.test.ts: mocks
 * campaignIntelligence.js, sequenceAutoConfig.js and sequenceGenerator.js so
 * this asserts exactly what the ROUTE does with the auto-determined
 * settings + the generator's proposal, without replaying every underlying
 * query those collaborators issue.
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
  return [undefined, undefined, { rowCount: 1, rows: [{ id: "m1", role, status: "active" }] }];
}
function queueResponses(responses: unknown[]) {
  for (const r of responses) queryMock.mockResolvedValueOnce(r);
}

function fakeProposal() {
  return {
    name: "Growth Journey sequence",
    description: "Auto-generated from real business context.",
    objective: "Book demos with the approved ICP",
    steps: [{ dayOffset: 0, stepType: "email", messageDraftVariantChannel: "email", purpose: "Introduction", taskInstructions: null }],
    whyRecommended: "Based on real gathered context",
    confidence: "medium" as const,
  };
}

const EMPTY_INTELLIGENCE = {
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
};

beforeEach(() => {
  queryMock.mockReset();
  releaseMock.mockReset();
  connectMock.mockClear();
  vi.resetModules();
  vi.doMock("../src/lib/campaignIntelligence.js", () => ({
    gatherCampaignIntelligence: vi.fn(async () => EMPTY_INTELLIGENCE),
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

describe("POST .../sequences/generate-from-growth-journey", () => {
  it("generates and creates a draft sequence with ZERO input required, using auto-determined settings from real context", async () => {
    const determined = {
      input: {
        objective: "Convert qualified prospects matching the approved \"Mid-market SaaS\" ICP into booked conversations.",
        targetIcpProfileId: "icp-1",
        preferredChannels: ["email", "linkedin", "call"],
        stepCount: 4,
        durationDays: 14,
        tone: "professional" as const,
        mainOfferOrCta: "Cut onboarding time in half",
      },
      targetIcpName: "Mid-market SaaS",
      contextSources: ["Stage 1: Business Setup", "Stage 4: Approved ICP", "Stage 5: Prospect Discovery"],
      warnings: [],
    };
    vi.doMock("../src/lib/sequenceAutoConfig.js", () => ({
      gatherSequenceAutoConfigContext: vi.fn(async () => ({})),
      determineSequenceSettingsFromGrowthJourney: vi.fn(() => determined),
    }));
    const proposal = fakeProposal();
    const generateMock = vi.fn(async () => ({
      status: "ok",
      proposal,
      providerName: "openai",
      message: null,
      modelUsed: "gpt-5.4-nano",
      usage: { inputTokens: 50, outputTokens: 100 },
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
      { rowCount: 1, rows: [] }, // DELETE sequence_steps
      { rowCount: 1, rows: [{ id: "s0" }] }, // INSERT step 0
      undefined, // audit event
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate-from-growth-journey`)
      .set("X-Dev-User-Id", USER_1)
      .send({}); // <-- no body at all: this is the whole point

    expect(res.status).toBe(201);
    expect(res.body.status).toBe("ok");
    expect(res.body.sequence.generation_source).toBe("ai");
    expect(res.body.contextSources).toEqual(determined.contextSources);
    expect(res.body.warnings).toEqual([]);

    // The generator was called with the AUTO-DETERMINED input, not anything
    // the (empty) request body supplied.
    expect(generateMock).toHaveBeenCalledTimes(1);
    const [, , , , generationInputArg, targetIcpNameArg] = generateMock.mock.calls[0];
    expect(generationInputArg).toMatchObject({ objective: determined.input.objective, stepCount: 4, durationDays: 14 });
    expect(targetIcpNameArg).toBe("Mid-market SaaS");

    const insertCall = queryMock.mock.calls.find(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequences"));
    expect(insertCall![0]).toContain("'ai'");
    expect(JSON.stringify(insertCall![1])).toContain("growth_journey");
  });

  it("surfaces honest missing-context warnings instead of silently fabricating settings, and still generates a conservative draft", async () => {
    const determined = {
      input: {
        objective: "Re-engage existing qualified prospects for this business and move them toward a conversation.",
        targetIcpProfileId: undefined,
        preferredChannels: ["linkedin", "call"],
        stepCount: 3,
        durationDays: 21,
        tone: "professional" as const,
        mainOfferOrCta: undefined,
      },
      targetIcpName: null,
      contextSources: [],
      warnings: [
        "No business goal or approved ICP found — using a conservative, generic objective. Complete Stage 1 (Business Setup) and Stage 4 (Approved ICP) for a sharper sequence.",
        "No qualified prospects exist yet (Stage 5: Prospect Discovery) — this sequence can be approved now but has nobody eligible to enroll until prospects qualify.",
        "No email or WhatsApp sending integration is configured — this sequence will rely on human-executed call/LinkedIn tasks only. Configure a sending integration in Settings to enable automated steps.",
      ],
    };
    vi.doMock("../src/lib/sequenceAutoConfig.js", () => ({
      gatherSequenceAutoConfigContext: vi.fn(async () => ({})),
      determineSequenceSettingsFromGrowthJourney: vi.fn(() => determined),
    }));
    const proposal = fakeProposal();
    vi.doMock("../src/lib/sequenceGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/sequenceGenerator.js")>("../src/lib/sequenceGenerator.js");
      return {
        ...actual,
        generateSequenceProposal: vi.fn(async () => ({
          status: "ok",
          proposal,
          providerName: "openai",
          message: null,
          modelUsed: "gpt-5.4-nano",
          usage: null,
        })),
      };
    });

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: "seq-2", name: proposal.name, status: "draft", generation_source: "ai" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: "s0" }] },
      undefined,
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate-from-growth-journey`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(201);
    expect(res.body.warnings).toHaveLength(3);
    expect(res.body.warnings[0]).toMatch(/No business goal or approved ICP/);
  });

  it("returns the honest not_configured status without creating any sequence when no LLM provider is set up", async () => {
    vi.doMock("../src/lib/sequenceAutoConfig.js", () => ({
      gatherSequenceAutoConfigContext: vi.fn(async () => ({})),
      determineSequenceSettingsFromGrowthJourney: vi.fn(() => ({
        input: { objective: "x", preferredChannels: [], stepCount: 4, durationDays: 14, tone: "professional", targetIcpProfileId: undefined, mainOfferOrCta: undefined },
        targetIcpName: null,
        contextSources: [],
        warnings: [],
      })),
    }));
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
    queueResponses([...mockMembership(), { rowCount: 1, rows: [{}] }]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate-from-growth-journey`)
      .set("X-Dev-User-Id", USER_1)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("not_configured");
    expect(res.body.sequence).toBeNull();
    expect(queryMock.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes("INSERT INTO sequences"))).toBe(false);
  });

  it("rejects a cross-project targetIcpProfileId override (tenant isolation preserved even for an advanced override)", async () => {
    vi.doMock("../src/lib/sequenceAutoConfig.js", () => ({
      gatherSequenceAutoConfigContext: vi.fn(async () => ({})),
      determineSequenceSettingsFromGrowthJourney: vi.fn(() => ({
        input: { objective: "x", preferredChannels: [], stepCount: 4, durationDays: 14, tone: "professional", targetIcpProfileId: undefined, mainOfferOrCta: undefined },
        targetIcpName: null,
        contextSources: [],
        warnings: [],
      })),
    }));

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] }, // project exists
      { rowCount: 0, rows: [] }, // icp lookup: not found for this project
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate-from-growth-journey`)
      .set("X-Dev-User-Id", USER_1)
      .send({ targetIcpProfileId: "99999999-9999-9999-9999-999999999999" });

    expect(res.status).toBe(400);
  });

  it("an explicit override (advanced edit) wins over the auto-determined value for that one field only", async () => {
    const determined = {
      input: { objective: "auto objective", preferredChannels: ["email"], stepCount: 4, durationDays: 14, tone: "professional" as const, targetIcpProfileId: undefined, mainOfferOrCta: undefined },
      targetIcpName: null,
      contextSources: [],
      warnings: [],
    };
    vi.doMock("../src/lib/sequenceAutoConfig.js", () => ({
      gatherSequenceAutoConfigContext: vi.fn(async () => ({})),
      determineSequenceSettingsFromGrowthJourney: vi.fn(() => determined),
    }));
    const proposal = fakeProposal();
    const generateMock = vi.fn(async () => ({ status: "ok", proposal, providerName: "openai", message: null, modelUsed: "m", usage: null }));
    vi.doMock("../src/lib/sequenceGenerator.js", async () => {
      const actual = await vi.importActual<typeof import("../src/lib/sequenceGenerator.js")>("../src/lib/sequenceGenerator.js");
      return { ...actual, generateSequenceProposal: generateMock };
    });

    const app = await buildApp();
    queueResponses([
      ...mockMembership(),
      { rowCount: 1, rows: [{}] },
      { rowCount: 1, rows: [{ id: "seq-3", name: proposal.name, status: "draft", generation_source: "ai" }] },
      { rowCount: 1, rows: [] },
      { rowCount: 1, rows: [{ id: "s0" }] },
      undefined,
    ]);

    const res = await request(app)
      .post(`/api/v1/tenants/${TENANT_A}/projects/${PROJECT_1}/sequences/generate-from-growth-journey`)
      .set("X-Dev-User-Id", USER_1)
      .send({ objective: "a human-overridden objective" });

    expect(res.status).toBe(201);
    const [, , , , generationInputArg] = generateMock.mock.calls[0];
    expect(generationInputArg).toMatchObject({ objective: "a human-overridden objective", preferredChannels: ["email"] });
  });
});
